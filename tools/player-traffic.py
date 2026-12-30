#!/usr/bin/env python3
"""Daily player traffic for playwebac.com, from the bridge's own log lines.

Per UTC day: visitors (addresses that reported anything from the page), NEW visitors
(first seen that day since launch), returning (seen on an earlier day), connected (got a
character list), entered (reached the world), peak open bridge sessions, game sessions
and their hours of play, and the busiest hours of new visitors. Our own addresses are
left out. Every count of people is a count of addresses (a household is one, a player
on two networks is two).

Sources: the Railway-era archive (~/webac-archive/railway/bridge/*.jsonl, launch to the
AWS cutover 2026-10-16 22:19Z) and CloudWatch through tools/aws-logs.sh (--json), read
with a filter for only the events counted here.

  python3 tools/player-traffic.py                # launch to now (CloudWatch: last 4 d)
  python3 tools/player-traffic.py --since 72h    # CloudWatch window (archive still read for "new")
  python3 tools/player-traffic.py --hours 2026-10-19   # new visitors by hour for one day
  python3 tools/player-traffic.py --since 30d --json   # everything above, plus by era, by world
                                                       # and by hour, as JSON (the /player-count skill)
  python3 tools/player-traffic.py --input lines.txt --no-archive --json   # from saved log lines (tests)
"""
import argparse, collections, glob, json, os, re, statistics, subprocess, sys, urllib.request
from datetime import datetime, timedelta, timezone

OURS = {'70.20.41.171', '184.193.176.126', '187.13.182.116', '187.14.125.31'}  # Jake / the AWS host / the cloud loop
ARCHIVE = os.path.expanduser('~/webac-archive/railway/bridge/*.jsonl')
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SERVERS_URL = 'https://bridge.playwebac.com/servers'
SNAPSHOT = os.path.join(REPO, 'tools/site/servers-snapshot.json')
COUNTED = ('client_preworld', 'client_world', 'session_open', 'session_close')
# A visitor tried a server: a login got an answer of any kind (the launcher A/B test's measure).
TRIED = ('char_list', 'login_refused', 'connect_failed', 'enter_ok', 'chargen_sent')
CW_FILTER = '{ ' + ' || '.join(f'$.event = "{e}"' for e in COUNTED) + ' }'


def era_name(era):
    """The era group a player picked: end of retail, the classic (Dark Majesty) profiles, or AC1999."""
    if era == 'eor':
        return 'End of Retail'
    if era.startswith('classic'):
        return 'Dark Majesty'
    if era.startswith('ac1999'):
        return 'AC1999'
    return era


def parse(line):
    """One log line (aws-logs JSON, the archive's JSON, or aws-logs text) as a dict, or None."""
    line = line.strip()
    i = line.find('{')
    if i >= 0:
        try:
            o = json.loads(line[i:])
            return o if 'event' in o and 't' in o else None
        except ValueError:
            pass
    if ' t="' not in line:
        return None
    o = {}
    for k, v in re.findall(r'(\w+)=("(?:[^"\\]|\\.)*"|\S+)', line):
        o[k] = json.loads(v) if v.startswith('"') else (None if v == 'null' else v)
    return o if 'event' in o and 't' in o else None


def archive():
    for path in sorted(glob.glob(ARCHIVE)):
        with open(path) as f:
            for line in f:
                o = parse(line)
                if o:
                    yield o


CACHE = os.path.expanduser('~/webac-archive/aws-traffic')  # outside the repo, like the Railway archive


def seconds(since):
    m = re.fullmatch(r'(\d+)([smhdw])', since)
    if not m:
        sys.exit(f'--since: expected e.g. 30d, 72h, 90m (got {since})')
    return int(m.group(1)) * {'s': 1, 'm': 60, 'h': 3600, 'd': 86400, 'w': 604800}[m.group(2)]


def fetch(since):
    out = subprocess.run(['bash', os.path.join(REPO, 'tools/aws-logs.sh'), 'bridge', '--since', since, '--json',
                          '--filter', CW_FILTER], capture_output=True, text=True, cwd=REPO)
    if out.returncode != 0:
        sys.exit(f'aws-logs failed (expired login? run `aws login --profile webac`):\n{out.stderr[-400:]}')
    return [o for o in map(parse, out.stdout.splitlines()) if o]


def cloudwatch(since, use_cache=True):
    """The counted events since `since`. A 30-day CloudWatch read takes over 10 minutes, so what was read is
    kept in CACHE (events.jsonl + meta.json: the span it covers) and a later run reads only the time after it."""
    now = datetime.now(timezone.utc).timestamp()
    need_from = now - seconds(since)
    events_path, meta_path = os.path.join(CACHE, 'events.jsonl'), os.path.join(CACHE, 'meta.json')
    try:
        meta = json.load(open(meta_path)) if use_cache else None
    except (OSError, ValueError):
        meta = None
    if meta and meta['from'] <= need_from + 3600:
        gap = max(5, int((now - meta['to']) / 60) + 5)  # minutes, with 5 of overlap (duplicates are dropped later)
        fresh = fetch(f'{gap}m')
        cached = [o for o in map(parse, open(events_path)) if o]
        span_from = meta['from']
    else:
        fresh, cached, span_from = fetch(since), [], need_from
    if use_cache:
        os.makedirs(CACHE, exist_ok=True)
        with open(events_path, 'a' if cached else 'w') as f:
            for o in fresh:
                f.write(json.dumps(o, separators=(',', ':')) + '\n')
        json.dump({'from': span_from, 'to': now}, open(meta_path, 'w'))
    start = datetime.fromtimestamp(need_from, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
    for o in (*cached, *fresh):
        if str(o['t']) >= start:
            yield o


def tool_key(env=None):
    """The bridge tool key, or '': WEBAC_TOOL_KEY, else the first line of WEBAC_TOOL_KEY_FILE /
    ~/.webac/tool-key when only its owner can read it (tools/lib/tool-key.mjs has the same rule).
    Read only: never created, printed or logged here."""
    env = os.environ if env is None else env
    key = env.get('WEBAC_TOOL_KEY', '').strip()
    if key:
        return key
    home = env.get('HOME', '').strip()
    path = env.get('WEBAC_TOOL_KEY_FILE', '').strip() or (os.path.join(home, '.webac', 'tool-key') if home else '')
    try:
        st = os.stat(path)
        if not path or not os.path.isfile(path) or st.st_mode & 0o077:
            return ''
        with open(path) as f:
            return f.readline().strip()
    except Exception:
        return ''


def server_names():
    """World id -> name: the bridge's live /servers, else the site's saved snapshot."""
    try:
        # No Origin from Python: the bridge takes the tool key instead (tools/lib/tool-key.mjs).
        key = tool_key()
        req = urllib.request.Request(SERVERS_URL, headers={'x-webac-tool-key': key} if key else {})
        with urllib.request.urlopen(req, timeout=10) as r:
            feed = json.load(r)
    except Exception:
        try:
            feed = json.load(open(SNAPSHOT))
        except Exception:
            return {}
    return {s['id'].lower(): s['name'] for s in feed.get('servers', []) if s.get('id')}


SOURCE_PREFIXES = ('old.', 'new.', 'np.', 'm.', 'mobile.', 'l.', 'lm.', 'out.', 'away.', 'amp.')


def source_name(src):
    """A page report's `src` (OBS.visit-source: 'direct', 'internal', 'other' or a host name) as the site it
    stands for: a site's mobile / link-shim hosts fold into it (old.reddit.com, l.facebook.com)."""
    src = str(src).lower()
    for p in SOURCE_PREFIXES:
        if src.startswith(p) and src.count('.') >= 2:
            return src[len(p):]
    return src


def num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def collect(source, window_start=None):
    """Aggregate the events. window_start (YYYY-MM-DD) limits the per-day rows, not first-seen."""
    first_seen = {}
    day = collections.defaultdict(lambda: {'v': set(), 'c': set(), 'e': set(), 'peak': 0, 'sessions': 0, 'ms': [],
                                           'era': collections.defaultdict(set), 'srv': collections.defaultdict(set)})
    enter_hours = collections.Counter()
    servers_all = collections.defaultdict(set)
    era_all = collections.defaultdict(set)
    entered_days = collections.defaultdict(set)
    view_test = {}  # address -> {'lv': set of launcher A/B tokens, 'tried': bool} (UX.launcher-simple-select)
    first_world = {}  # address -> (t, world id) of its first world entry in the window
    sources = {}  # address -> (t, source) of its earliest sourced page report in the window
    seen_keys = set()
    for o in source:
        ip = o.get('ip')
        ev, out, t = o.get('event'), o.get('outcome'), str(o['t'])
        if ev not in COUNTED:
            continue
        # Somebody's own build of the public source (build "local-<ms>", never a deployed build) reports to our
        # bridge too; it is not a visit to playwebac.com (2026-12-14: 46 such addresses against 14 real ones).
        if str(o.get('build') or '').startswith('local-'):
            continue
        key = (t, ev, ip, out, o.get('session'))
        if key in seen_keys:
            continue
        seen_keys.add(key)
        d = t[:10]
        active = num(o.get('active'))
        if active is not None and (not window_start or d >= window_start):
            day[d]['peak'] = max(day[d]['peak'], int(active))  # every session, ours included: the bridge's load
        if not ip or ip in OURS or ip.startswith('10.') or ip.startswith('127.'):
            continue
        # A probe-only socket (no ?server: the relay link, or any page that opens the bridge and leaves) is not a
        # visit by itself: a visitor is an address whose page reported, or that opened a game session
        # (2026-12-14: 245 addresses opened nothing but ~100 ms probe sockets, from 09:00Z on).
        if ev == 'session_open' and not o.get('server'):
            continue
        if ev == 'session_close':
            if window_start and d < window_start:
                continue
            row = day[d]
            dur = num(o.get('durationMs'))
            if o.get('server') and dur and dur >= 60_000:  # a game session, not a launcher world-list probe
                row['sessions'] += 1
                row['ms'].append(dur)
            continue
        if ip not in first_seen or t < first_seen[ip]:
            first_seen[ip] = t
        if window_start and d < window_start:
            continue
        row = day[d]
        row['v'].add(ip)
        if o.get('lv') in ('short', 'full', 'short-all'):
            view_test.setdefault(ip, {'lv': set(), 'tried': False})['lv'].add(o['lv'])
        if ip in view_test and ((ev == 'session_open' and o.get('server')) or out in TRIED):
            view_test[ip]['tried'] = True
        if o.get('src') and (ip not in sources or t < sources[ip][0]):
            sources[ip] = (t, source_name(o['src']))
        if out == 'char_list':
            row['c'].add(ip)
        if out == 'enter_ok':
            row['e'].add(ip)
            era = era_name(o.get('era') or 'unknown')
            srv = (o.get('server') or '?').lower()
            row['era'][era].add(ip)
            row['srv'][srv].add(ip)
            era_all[era].add(ip)
            servers_all[srv].add(ip)
            entered_days[ip].add(d)
            if ip not in first_world or t < first_world[ip][0]:
                first_world[ip] = (t, srv)
            enter_hours[t[11:13]] += 1
    return first_seen, day, enter_hours, servers_all, era_all, entered_days, sources, first_world, view_test


def report(first_seen, day, enter_hours, servers_all, era_all, entered_days, names, sources=None, first_world=None, view_test=None):
    new_by_day = collections.Counter(t[:10] for t in first_seen.values())
    days = []
    for d in sorted(day):
        r = day[d]
        ms = r['ms']
        days.append({
            'day': d, 'visitors': len(r['v']), 'new': new_by_day.get(d, 0),
            'returning': sum(1 for ip in r['v'] if first_seen[ip][:10] < d),
            'connected': len(r['c']), 'entered': len(r['e']), 'peakSessions': r['peak'],
            'gameSessions': r['sessions'], 'playHours': round(sum(ms) / 3_600_000, 1),
            'medianSessionMin': round(statistics.median(ms) / 60_000) if ms else 0,
        })
    era_by_day = [{'day': d, 'era': era, 'players': len(ips)} for d in sorted(day) for era, ips in sorted(day[d]['era'].items())]
    # Coming back, per world. `returned` = of its players, those who entered THIS world on 2+ days.
    # `startedHere` = players whose first world entry in the window was here; `startedReturned` = of those, the
    # ones who played on 2+ days on any world: does the world a player lands on first decide whether they stay?
    # Players who first entered late in the window have had less time to return.
    days_on = collections.defaultdict(lambda: collections.Counter())
    for r in day.values():
        for s, ips in r['srv'].items():
            for ip in ips:
                days_on[s][ip] += 1
    started = collections.defaultdict(list)
    for ip, (_, s) in (first_world or {}).items():
        started[s].append(ip)
    worlds = sorted(({'world': names.get(s, s[:8]), 'players': len(ips),
                      'returned': sum(1 for n in days_on[s].values() if n >= 2),
                      'startedHere': len(started[s]),
                      'startedReturned': sum(1 for ip in started[s] if len(entered_days[ip]) >= 2)}
                     for s, ips in servers_all.items()), key=lambda w: -w['players'])
    regulars = collections.Counter(min(len(ds), 7) for ds in entered_days.values())
    # OBS.visit-source: each address counts once, under the source of its first sourced visit in the window.
    sources = sources or {}
    by_source = collections.defaultdict(lambda: {'visitors': 0, 'new': 0, 'entered': 0})
    window_start = min(day) if day else ''
    for ip, (_, src) in sources.items():
        row = by_source[src]
        row['visitors'] += 1
        row['new'] += first_seen[ip][:10] >= window_start
        row['entered'] += ip in entered_days
    # UX.launcher-simple-select: first-time browsers by the server screen they were shown.
    launcher_test = []
    vt = view_test or {}
    for group in ('short', 'full'):
        ips = [ip for ip, r in vt.items() if ('full' in r['lv']) == (group == 'full') and (group == 'full' or r['lv'] & {'short', 'short-all'})]
        launcher_test.append({'group': group, 'visitors': len(ips), 'tried': sum(1 for ip in ips if vt[ip]['tried']),
                              'entered': sum(1 for ip in ips if ip in entered_days),
                              'openedAll': sum(1 for ip in ips if 'short-all' in vt[ip]['lv'])})
    return {
        'launcherTest': launcher_test if vt else [],
        'generatedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%MZ'),
        'note': 'people = distinct addresses; peakSessions counts every open bridge session, launcher and ours included; '
                'playHours = the length of the game sessions that ended that day (a long session counts on its last day); '
                'byWorld: returned = entered that world on 2+ days; startedHere = first world entry in the window was there, '
                'startedReturned = of those, played on 2+ days anywhere; '
                'launcherTest = first-time browsers by the server screen shown (short = one world per kind of game, full = the '
                'whole list): visitors, of them tried a server, entered, and opened the whole list from the short view '
                '(since the 2026-12-30 deploy; an address seen in both groups counts as full); '
                'bySource = addresses by the referring site of their first visit that named one (recorded since '
                '2026-12-22; direct = no referrer, internal = from our own pages)',
        'days': days,
        'eraByDay': era_by_day,
        'byEra': {k: len(v) for k, v in sorted(era_all.items(), key=lambda kv: -len(kv[1]))},
        'byWorld': worlds,
        'enteredByUtcHour': {f'{h:02d}': enter_hours.get(f'{h:02d}', 0) for h in range(24)},
        'bySource': sorted(({'source': k, **v} for k, v in by_source.items()), key=lambda r: (-r['visitors'], r['source'])),
        'daysPlayed': {('7+' if n == 7 else str(n)): c for n, c in sorted(regulars.items())},
        'totals': {'players': len(entered_days), 'visitors': len({ip for r in day.values() for ip in r['v']}),
                   'playHours': round(sum(sum(r['ms']) for r in day.values()) / 3_600_000, 1)},
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--since', default='4d', help='CloudWatch window (AWS since 2026-10-16 22:19Z)')
    ap.add_argument('--hours', help='YYYY-MM-DD: new visitors by UTC hour that day')
    ap.add_argument('--json', action='store_true', help='the full report as JSON')
    ap.add_argument('--days', type=int, help='with --json: only the last N days of rows (first-seen still uses all)')
    ap.add_argument('--input', help='read log lines from this file instead of CloudWatch')
    ap.add_argument('--no-archive', action='store_true', help='skip the Railway-era archive')
    ap.add_argument('--no-cache', action='store_true', help='read CloudWatch afresh and leave the local cache alone')
    a = ap.parse_args()

    def source():
        if not a.no_archive:
            yield from archive()
        if a.input:
            with open(a.input) as f:
                for line in f:
                    o = parse(line)
                    if o:
                        yield o
        else:
            yield from cloudwatch(a.since, not a.no_cache)

    start = (datetime.now(timezone.utc) - timedelta(days=a.days - 1)).strftime('%Y-%m-%d') if a.days else None
    first_seen, day, enter_hours, servers_all, era_all, entered_days, sources, first_world, view_test = collect(source(), start)

    if a.hours:
        h = collections.Counter(t[11:13] for t in first_seen.values() if t[:10] == a.hours)
        print(f'new visitors by UTC hour, {a.hours}: ' + (' '.join(f'{k}h:{v}' for k, v in sorted(h.items())) or 'none'))
        return
    if a.json:
        names = {} if a.input else server_names()
        print(json.dumps(report(first_seen, day, enter_hours, servers_all, era_all, entered_days, names, sources, first_world, view_test), indent=1))
        return
    new_by_day = collections.Counter(t[:10] for t in first_seen.values())
    print('day         visitors  new  connected  entered')
    for d in sorted(day):
        r = day[d]
        if not r['v']:
            continue
        print(f'{d}  {len(r["v"]):8}  {new_by_day.get(d, 0):3}  {len(r["c"]):9}  {len(r["e"]):7}')


if __name__ == '__main__':
    main()
