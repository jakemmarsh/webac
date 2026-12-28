// ACE physics harness (tools/ace-physics-harness/run.sh): builds caster, target, door and projectile PhysicsObjs from
// the live ACE image's own ACE.Server.dll over our DATs, places them with enter_world, launches a bolt with ACE's
// spawn maths (WorldObject_Magic.CalculatePreOffset / CalculateProjectileOrigins / CalculateProjectileVelocity, copied
// below for one bolt), runs IsProjectileVisible and update_object ticks, and records what OnCollideObject /
// OnCollideEnvironment saw (Harmony prefixes; the WorldObjects are bare shells, so no game logic runs).
using System;
using System.Collections.Generic;
using System.Linq;
using System.Numerics;
using System.Reflection;
using System.Runtime.CompilerServices;
using HarmonyLib;
using System.Threading.Tasks;
using ACE.DatLoader;
using ACE.Entity;
using ACE.Entity.Enum;
using ACE.Entity.Enum.Properties;
using ACE.Server.Entity;
using ACE.Server.Managers;
using ACE.Server.Physics;
using ACE.Server.Physics.Animation;
using ACE.Server.Physics.Common;
using ACE.Server.WorldObjects;
using PPos = ACE.Server.Physics.Common.Position;

static class Rec {
  public static List<string> Events = new();
}

static class Patches {
  public static bool Skip() => false;
  public static bool ProjObj(WorldObject __instance, WorldObject __0) { var target = __0;
    Rec.Events.Add($"OnCollideObject(proj={(__instance is SpellProjectile)} target={(target is Creature ? "creature" : "?")} tguid={target?.Guid.Full:X8})");
    return false;
  }
  public static bool ProjEnv(WorldObject __instance) { Rec.Events.Add($"OnCollideEnvironment(proj={(__instance is SpellProjectile)})"); return false; }
}

class Program {
  static bool Verbose;
  static bool FollowFloor;
  static Vector3 TargetVel = Vector3.Zero;
  static uint siteCell;
  static Dictionary<string, Vector3> siteCache = new();
  static void V(string m) { if (Verbose) Console.WriteLine(m); }
  static uint nextGuid = 0x80001000;
  static T Uninit<T>() {
    var o = (T)RuntimeHelpers.GetUninitializedObject(typeof(T));
    typeof(WorldObject).GetField("<Biota>k__BackingField", BindingFlags.NonPublic | BindingFlags.Instance).SetValue(o, new ACE.Entity.Models.Biota());
    typeof(WorldObject).GetField("BiotaDatabaseLock", BindingFlags.Public | BindingFlags.Instance).SetValue(o, new System.Threading.ReaderWriterLockSlim());
    return o;
  }
  static WeenieObject Weenie(WorldObject wo) {
    var w = new WeenieObject();
    var info = (WorldObjectInfo)RuntimeHelpers.GetUninitializedObject(typeof(WorldObjectInfo));
    typeof(WorldObjectInfo).GetField("WorldObjectRef").SetValue(info, new WeakReference<WorldObject>(wo));
    typeof(WeenieObject).GetField("WorldObjectInfo").SetValue(w, info);
    return w;
  }
  static List<object> keep = new();
  static PhysicsObj Creature(uint setup, float scale, WorldObject wo, PhysicsState state) {
    keep.Add(wo);
    var p = new PhysicsObj();
    p.makeAnimObject(setup, true);
    var g = new ObjectGuid(nextGuid++);
    // guid on the uninitialized WorldObject
    SetGuid(wo, g);
    p.set_object_guid(g);
    p.set_weenie_obj(Weenie(wo));
    p.SetScaleStatic(scale);
    p.State = state;
    SetPhys(wo, p);
    return p;
  }
  static void SetPhys(WorldObject wo, PhysicsObj p) {
    typeof(WorldObject).GetProperty("PhysicsObj").GetSetMethod(true).Invoke(wo, new object[] { p });
  }
  static void SetGuid(WorldObject wo, ObjectGuid g) {
    var f = typeof(WorldObject).GetField("<Guid>k__BackingField", BindingFlags.NonPublic | BindingFlags.Instance);
    f.SetValue(wo, g);
  }
  static void Tick(double dt) {
    var prop = typeof(Timers).GetProperty("PortalYearTicks");
    prop.SetValue(null, Timers.PortalYearTicks + dt);
  }

  static void Main(string[] args) {
    try { Run(args); } catch (Exception e) { Console.WriteLine(e); } Environment.Exit(0);
  }
  static void Run(string[] args) {
    log4net.Config.BasicConfigurator.Configure(new log4net.Appender.ConsoleAppender { Threshold = log4net.Core.Level.Warn, Layout = new log4net.Layout.SimpleLayout() });
    System.Text.Encoding.RegisterProvider(System.Text.CodePagesEncodingProvider.Instance);
    // A Dark Majesty portal's SkillTable already holds the retired skills ACE adds back to the end-of-retail one.
    if (Environment.GetEnvironmentVariable("ACE_DAT_SET") is { Length: > 0 })
      new Harmony("datset").Patch(typeof(ACE.DatLoader.FileTypes.SkillTable).GetMethod("AddRetiredSkills"), new HarmonyMethod(typeof(Patches).GetMethod("Skip")));
    DatManager.Initialize("/dat", true);
    var pe = new PhysicsEngine(new ObjectMaint(), new SmartBox()); pe.Server = true;
    TaskScheduler.UnobservedTaskException += (s2, e2) => e2.SetObserved();
    // cache properties that physics reads
    var cacheObj = typeof(PropertyManager).GetField("CachedBooleanSettings", BindingFlags.NonPublic | BindingFlags.Static | BindingFlags.Public).GetValue(null);
    var ceType = typeof(PropertyManager).Assembly.GetTypes().First(t => t.Name == "ConfigurationEntry`1").MakeGenericType(typeof(bool));
    var entry = Activator.CreateInstance(ceType, BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance, null, new object[] { true, false, "" }, null);
    cacheObj.GetType().GetProperty("Item").SetValue(cacheObj, entry, new object[] { "spell_projectile_ethereal" });

    var h = new Harmony("pb");
    var pre = new HarmonyMethod(typeof(Patches).GetMethod("Skip"));
    foreach (var t in typeof(WorldObject).Assembly.GetTypes().Where(t => typeof(WorldObject).IsAssignableFrom(t))) {
      foreach (var m in t.GetMethods(BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.DeclaredOnly)) {
        if (m.IsAbstract) continue;
        if (m.Name == "OnCollideObject" && m.GetParameters().Length == 1) h.Patch(m, new HarmonyMethod(typeof(Patches).GetMethod("ProjObj")));
        else if (m.Name == "OnCollideEnvironment" && m.GetParameters().Length == 0) h.Patch(m, new HarmonyMethod(typeof(Patches).GetMethod("ProjEnv")));
        else if (m.Name == "OnCollideObjectEnd") h.Patch(m, pre);
      }
    }
    foreach (var m in typeof(Player).GetMethods().Where(m => m.Name == "HandleFallingDamage")) h.Patch(m, pre); // "jumps": a body landing hard has no vitals here
    foreach (var m in typeof(WorldObject).GetMethods().Where(m => m.Name == "SetProperty" || m.Name == "SyncLocation")) h.Patch(m, pre);

    var mode = args.Length > 0 ? args[0] : "sweep";
    var tvEnv = Environment.GetEnvironmentVariable("TV");
    if (!string.IsNullOrEmpty(tvEnv)) { var a = tvEnv.Split(',').Select(float.Parse).ToArray(); TargetVel = new Vector3(a[0], a[1], a[2]); Console.WriteLine($"target velocity (caster frame: +Y toward caster? no: +Y away from caster) {TargetVel}"); }
    if (mode == "cell") {
      var id = Convert.ToUInt32(args[1], 16);
      var lc = LScape.get_landcell(id);
      Console.WriteLine($"landcell {lc?.GetType().Name} id={lc?.ID:X8}");
      var env = lc as ACE.Server.Physics.Common.EnvCell;
      Console.WriteLine($"pos={env?.Pos.Frame.Origin} rot={env?.Pos.Frame.Orientation}");
      for (var dz = -3f; dz <= 3f; dz += 0.5f) {
        var pt = env.Pos.Frame.Origin + new Vector3(0, 0, dz);
        Console.WriteLine($" dz={dz} in={env.point_in_cell(pt)}");
      }
      return;
    }
    if (mode == "stairs") {
      // args: lb setup scale x y [x y ...]: caster at each x,y on its floor; target along bearings, following the floor
      FollowFloor = true;
      var lb = Convert.ToUInt32(args[1], 16); var setupS = Convert.ToUInt32(args[2], 16); var scaleS = float.Parse(args[3]);
      for (var i = 4; i + 1 < args.Length; i += 2) {
        var x = float.Parse(args[i]); var y = float.Parse(args[i + 1]);
        foreach (var lvl in Column(lb, x, y)) {
          if (lvl.lo > 5) continue;
          siteCache["X"] = new Vector3(x, y, lvl.lo); siteCell = lvl.cell;
          Console.WriteLine($"== caster ({x},{y}) cell {lvl.cell:X8} floor {lvl.lo:0.00}");
          foreach (var b in new[] { -30f, 0f, 30f, 150f, 180f, 210f })
            foreach (var d in new[] { 1.2f, 1.4f, 1.6f, 1.8f, 2.0f, 2.5f, 3.0f, 4.0f, 5.0f }) {
              var r = Shot(setupS, scaleS, d, b, "X");
              Console.WriteLine($"  brg={b,4} D={d:0.0} {(r.Contains("OnCollideObject") ? "HIT " : "MISS")} {r}");
            }
        }
      }
      return;
    }
    if (mode == "door") {
      // args: lb cx cy tx ty [doorOpen]
      var lb = Convert.ToUInt32(args[1], 16);
      float cx = float.Parse(args[2]), cy = float.Parse(args[3]), tx = float.Parse(args[4]), ty = float.Parse(args[5]);
      var withDoor = args.Length <= 6 || args[6] != "nodoor";
      var dWo = Uninit<Door>(); keep.Add(dWo);
      var door = PhysicsObj.makeObject(0x0200024F, 0x70145010, true);
      SetGuid(dWo, new ObjectGuid(0x70145010)); door.set_object_guid(new ObjectGuid(0x70145010)); door.set_weenie_obj(Weenie(dWo)); SetPhys(dWo, door);
      door.State = PhysicsState.ReportCollisions | PhysicsState.IgnoreCollisions | (door.State & PhysicsState.HasPhysicsBSP);
      Console.WriteLine($"door state {door.State} parts {door.PartArray?.NumParts}");
      if (withDoor) {
        var dpos = new PPos(0x0145010D, new AFrame(new Vector3(100f, -34.75f, -6f), new Quaternion(0, 0, -1, 0)));
        door.Position.ObjCellID = 0x0145010D;
        Console.WriteLine($"door enter {door.enter_world(dpos)} cell {door.CurCell?.ID:X8}");
      }
      var cf = FloorAt(lb, cx, cy, 0f) ?? throw new Exception("no caster floor");
      var tf = FloorAt(lb, tx, ty, cf.z + 0.3f) ?? throw new Exception("no target floor");
      siteCache["X"] = new Vector3(cx, cy, cf.z); siteCell = cf.cell;
      TargetOverride = (tf.cell, new Vector3(tx, ty, tf.z));
      Verbose = true;
      var dd = MathF.Sqrt((tx - cx) * (tx - cx) + (ty - cy) * (ty - cy));
      Console.WriteLine($"caster ({cx},{cy},{cf.z:0.0}) target ({tx},{ty},{tf.z:0.0}) D={dd:0.00}: {Shot(0x02000059, 1f, dd, 0, "X")}");
      return;
    }
    if (mode == "grid") {
      // caster on each floor point in [cx0,cx1]x[cy0,cy1]; target on every floor point within rmin..rmax; report misses
      FollowFloor = false;
      var lb = Convert.ToUInt32(args[1], 16); var setupS = Convert.ToUInt32(args[2], 16); var scaleS = float.Parse(args[3]);
      float cx0 = float.Parse(args[4]), cx1 = float.Parse(args[5]), cy0 = float.Parse(args[6]), cy1 = float.Parse(args[7]);
      float rmax = float.Parse(args[8]); float st = float.TryParse(Environment.GetEnvironmentVariable("STEP"), out var stv) ? stv : 0.5f;
      var all = Environment.GetEnvironmentVariable("ALL") == "1";
      // Floors searched: ZMIN <= floor < ZMAX (default below 4 m; a dungeon's upper storeys need ZMIN=17 ZMAX=19 etc.).
      float zmin = float.TryParse(Environment.GetEnvironmentVariable("ZMIN"), out var zmn) ? zmn : float.NegativeInfinity;
      float zmax = float.TryParse(Environment.GetEnvironmentVariable("ZMAX"), out var zmx) ? zmx : 4f;
      int hits = 0, misses = 0;
      var missByD = new SortedDictionary<int, (int h, int m)>();
      for (var cx = cx0; cx <= cx1 + 1e-3; cx += st) for (var cy = cy0; cy <= cy1 + 1e-3; cy += st)
      foreach (var cl in Column(lb, cx, cy).Where(c => c.lo < zmax && c.lo >= zmin)) {
        for (var tx = cx - rmax; tx <= cx + rmax + 1e-3; tx += st) for (var ty = cy - rmax; ty <= cy + rmax + 1e-3; ty += st) {
          var dd = MathF.Sqrt((tx - cx) * (tx - cx) + (ty - cy) * (ty - cy));
          if (dd < 1.0f || dd > rmax) continue;
          foreach (var tl in Column(lb, tx, ty).Where(c => c.lo < zmax + 3f && MathF.Abs(c.lo - cl.lo) < 3.0f)) {
            TargetOverride = (tl.cell, new Vector3(tx, ty, tl.lo));
            siteCache["X"] = new Vector3(cx, cy, cl.lo); siteCell = cl.cell;
            var r = Shot(setupS, scaleS, dd, 0, "X");
            TargetOverride = null;
            if (!r.Contains("realD")) continue;
            var hit = r.Contains("OnCollideObject");
            var key = (int)MathF.Round(dd);
            missByD.TryGetValue(key, out var e); missByD[key] = hit ? (e.h + 1, e.m) : (e.h, e.m + 1);
            if (hit) { hits++; if (all) Console.WriteLine($"HIT c=({cx},{cy},{cl.lo:0.00},{cl.cell:X8}) t=({tx},{ty},{tl.lo:0.00},{tl.cell:X8}) D={dd:0.00} :: {r}"); } else { misses++; Console.WriteLine($"MISS c=({cx},{cy},{cl.lo:0.00},{cl.cell:X8}) t=({tx},{ty},{tl.lo:0.00},{tl.cell:X8}) D={dd:0.00} :: {r}"); }
          }
        }
      }
      foreach (var kv in missByD) Console.WriteLine($"D~{kv.Key}: hits {kv.Value.h} misses {kv.Value.m}");
      return;
    }
    if (mode == "pairs") {
      // args: lb setup scale file; each line "cx cy cz tx ty tz": caster and target feet near those heights (an A/B
      // of one client check against ACE, e.g. tools' line-of-fire spot suggestions). Prints HIT / MISS per line.
      var lb = Convert.ToUInt32(args[1], 16); var setupS = Convert.ToUInt32(args[2], 16); var scaleS = float.Parse(args[3]);
      foreach (var line in System.IO.File.ReadAllLines(args[4])) {
        var f = line.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(float.Parse).ToArray();
        if (f.Length < 6) continue;
        var cf = FloorAt(lb, f[0], f[1], f[2] + 0.3f); var tf = FloorAt(lb, f[3], f[4], f[5] + 0.3f);
        if (cf == null || tf == null) { Console.WriteLine($"NOFLOOR {line}"); continue; }
        siteCache["X"] = new Vector3(f[0], f[1], cf.Value.z); siteCell = cf.Value.cell;
        TargetOverride = (tf.Value.cell, new Vector3(f[3], f[4], tf.Value.z));
        var r = Shot(setupS, scaleS, 0, 0, "X");
        TargetOverride = null;
        Console.WriteLine($"{(r.Contains("OnCollideObject") ? "HIT" : "MISS")} {line} :: {r}");
      }
      return;
    }
    if (mode == "walk") {
      // args: lb x0 y0 x1 y1 [step]: a human (Setup 0x02000001) placed on the ground at landblock-local (x0, y0) with
      // enter_world, then walked toward (x1, y1) by `step` m transitions (PhysicsObj.transition + SetPositionInternal,
      // the path a grounded mover's every frame takes). Prints the cell, origin and contact after each step: where
      // ACE's physics keeps a body walking over an EnvCell that lies under the landscape (BUG.building-floor-sink-a1a4).
      var lb = Convert.ToUInt32(args[1], 16);
      float x0 = float.Parse(args[2]), y0 = float.Parse(args[3]), x1 = float.Parse(args[4]), y1 = float.Parse(args[5]);
      var st = args.Length > 6 ? float.Parse(args[6]) : 0.25f;
      var landCell = (lb << 16) | (uint)((int)(x0 / 24) * 8 + (int)(y0 / 24) + 1);
      var ground = new ACE.Entity.Position(landCell, x0, y0, 200f, 0, 0, 0, 1).GetTerrainZ();
      var wo = Uninit<Player>();
      var body = Creature(0x02000001, 1.0f, wo, PhysicsState.ReportCollisions | PhysicsState.Gravity | PhysicsState.EdgeSlide);
      body.Position.ObjCellID = landCell;
      var ok = body.enter_world(new PPos(landCell, new AFrame(new Vector3(x0, y0, ground), Quaternion.Identity)));
      body.TransientState |= TransientStateFlags.Contact | TransientStateFlags.OnWalkable;
      Console.WriteLine($"enter {ok} cell {body.CurCell?.ID:X8} at {body.Position.Frame.Origin} terrain {ground:0.00} state {body.TransientState}");
      var dir = Vector3.Normalize(new Vector3(x1 - x0, y1 - y0, 0));
      var n = (int)MathF.Ceiling(Vector2.Distance(new Vector2(x0, y0), new Vector2(x1, y1)) / st);
      for (var i = 0; i < n; i++) {
        var from = new PPos(body.Position);
        var to = new PPos(body.Position); to.Frame.Origin += dir * st;
        var tr = body.transition(from, to, false);
        if (tr == null) { Console.WriteLine($"step {i}: no valid position (blocked)"); continue; }
        body.SetPositionInternal(tr);
        var o = body.Position.Frame.Origin;
        Console.WriteLine($"step {i}: cell {body.CurCell?.ID:X8} ({o.X:0.00}, {o.Y:0.00}, {o.Z:0.00}) contact={body.TransientState.HasFlag(TransientStateFlags.Contact)} walkable={body.TransientState.HasFlag(TransientStateFlags.OnWalkable)}");
      }
      return;
    }
    if (mode == "jumps") {
      // args: file. One jump per line, "cell(hex) x y z heading speed height [fps=30] [runM=0]" (landblock-local): a human
      // (Setup 0x02000001) runs runM m at `speed` m/s along the heading, then leaves the ground with the launch of a jump
      // of `height` m (sqrt(2 g h)) and that speed, one transition + SetPositionInternal a frame (handle_all_collisions
      // takes the velocity into a face away) until it lands. Prints "JUMP <line> => peak P m, air S s, dist D m, landed x y z cell";
      // TRACE=1 prints each frame (webac#44: what a ceiling, a lintel or a pit's far edge does to a jump in ACE's port).
      var trace = Environment.GetEnvironmentVariable("TRACE") == "1";
      foreach (var line in System.IO.File.ReadLines(args[1])) {
        var f = line.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
        if (f.Length < 7) continue;
        var cell = Convert.ToUInt32(f[0], 16);
        float x = float.Parse(f[1]), y = float.Parse(f[2]), z = float.Parse(f[3]), hd = float.Parse(f[4]) * MathF.PI / 180f;
        float speed = float.Parse(f[5]), height = float.Parse(f[6]), dt = 1f / (f.Length > 7 ? float.Parse(f[7]) : 30f), runM = f.Length > 8 ? float.Parse(f[8]) : 0;
        LScape.get_landcell(cell);
        var body = Creature(0x02000001, 1.0f, Uninit<Player>(), PhysicsState.ReportCollisions | PhysicsState.Gravity | PhysicsState.EdgeSlide);
        body.Position = new PPos(cell, new AFrame(new Vector3(x, y, z + 0.005f), Quaternion.Identity));
        body.set_cell_id(cell);
        body.change_cell(LScape.get_landcell(cell));
        body.TransientState |= TransientStateFlags.Contact | TransientStateFlags.OnWalkable;
        body.ContactPlane = new System.Numerics.Plane(Vector3.UnitZ, -z); body.ContactPlaneCellID = cell;
        var dir = new Vector3(MathF.Sin(hd), MathF.Cos(hd), 0);
        for (float gone = 0; gone < runM; gone += speed * dt) {
          var to = new PPos(body.Position); to.Frame.Origin += dir * speed * dt;
          var tr = body.transition(body.Position, to, false);
          if (tr != null) body.SetPositionInternal(tr);
        }
        var start = body.Position.Frame.Origin; float peak = 0, air = 0;
        body.TransientState &= ~(TransientStateFlags.Contact | TransientStateFlags.OnWalkable);
        body.Velocity = dir * speed + Vector3.UnitZ * MathF.Sqrt(2 * 9.8f * height);
        for (var i = 0; i < 600; i++) {
          var to = new PPos(body.Position);
          to.Frame.Origin += body.Velocity * dt + new Vector3(0, 0, -9.8f) * 0.5f * dt * dt;
          body.Velocity += new Vector3(0, 0, -9.8f) * dt;
          var tr = body.transition(body.Position, to, false); air += dt;
          if (tr == null) { if (trace) Console.WriteLine($"  {i}: null"); continue; }
          body.SetPositionInternal(tr);
          var o = body.Position.Frame.Origin; peak = MathF.Max(peak, o.Z - start.Z);
          if (trace) Console.WriteLine($"  {i}: ({o.X:0.000}, {o.Y:0.000}, {o.Z:0.000}) v {body.Velocity} cell {body.CurCell?.ID:X8} {body.TransientState} cn {tr.CollisionInfo.CollisionNormal}");
          if (body.TransientState.HasFlag(TransientStateFlags.OnWalkable)) break;
        }
        var e = body.Position.Frame.Origin;
        Console.WriteLine($"JUMP {line} => peak {peak:0.00} m, air {air:0.00} s, dist {Vector2.Distance(new Vector2(start.X, start.Y), new Vector2(e.X, e.Y)):0.00} m, landed {e.X:0.00} {e.Y:0.00} {e.Z:0.00} {body.CurCell?.ID:X8}");
        Cleanup(body, null, null);
      }
      return;
    }
    if (mode == "runs") {
      // args: file. One run per line, "cell(hex) x y z heading step frames [heading frames ...]" (landblock-local, heading 0 = north, 90 = east):
      // a human (Setup 0x02000001) put on the floor there and run with a held heading, one PhysicsObj.transition +
      // SetPositionInternal per frame (the sliding normal and contact plane carry over, as in play). A blocked frame
      // leaves the body where it is but keeps the sliding normal (CPhysicsObj::SetPositionInternal @ 00515330 runs for
      // every non-null transition). Prints "RUN <line> => x y z cell travelled ..." (BUG.wedged-by-furniture); TRACE=1 prints each frame.
      var trace = Environment.GetEnvironmentVariable("TRACE") == "1";
      foreach (var line in System.IO.File.ReadLines(args[1])) {
        var f = line.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
        if (f.Length < 7) continue;
        var cell = Convert.ToUInt32(f[0], 16);
        float x = float.Parse(f[1]), y = float.Parse(f[2]), z = float.Parse(f[3]), hd = float.Parse(f[4]);
        // "step/first": the first frame's own length (another phase of the client's 1/30 s clock).
        var sf = f[5].Split('/'); float st = float.Parse(sf[0]), first = float.Parse(sf[^1]);
        var legs = new List<(float h, int n)> { (hd, int.Parse(f[6])) };
        for (var j = 7; j + 1 < f.Length; j += 2) legs.Add((float.Parse(f[j]), int.Parse(f[j + 1])));
        LScape.get_landcell(cell);
        var body = Creature(0x02000001, 1.0f, Uninit<Player>(), PhysicsState.ReportCollisions | PhysicsState.Gravity | PhysicsState.EdgeSlide);
        body.Position = new PPos(cell, new AFrame(new Vector3(x, y, z + 0.005f), Quaternion.Identity));
        // Put exactly there, touching or overlapping what it touches: enter_world would push it to a free spot.
        body.set_cell_id(cell);
        body.change_cell(LScape.get_landcell(cell));
        body.TransientState |= TransientStateFlags.Contact | TransientStateFlags.OnWalkable;
        body.ContactPlane = new System.Numerics.Plane(Vector3.UnitZ, -z); body.ContactPlaneCellID = cell;
        float travelled = 0; int blocked = 0; var whole = st; st = first;
        foreach (var (ha, i) in legs.SelectMany(l => Enumerable.Range(0, l.n).Select(k => (l.h * MathF.PI / 180f, k)))) {
          var dir = new Vector3(MathF.Sin(ha), MathF.Cos(ha), 0);
          var a = body.Position.Frame.Origin;
          var to = new PPos(body.Position); to.Frame.Origin += dir * st; st = whole;
          var tr = body.transition(body.Position, to, false);
          if (tr == null) { blocked++; if (trace) Console.WriteLine($"  {i}: null"); continue; }
          body.SetPositionInternal(tr);
          var o = body.Position.Frame.Origin; travelled += Vector3.Distance(a, o);
          if (trace) Console.WriteLine($"  {i}: ({o.X:0.0000}, {o.Y:0.0000}, {o.Z:0.0000}) cell {body.CurCell?.ID:X8} {body.TransientState} slide {body.SlidingNormal} cn {tr.CollisionInfo.CollisionNormal} objs [{string.Join(",", tr.CollisionInfo.CollideObject.Select(c => $"{c.PartArray?.Setup?._dat?.Id:X8}@{c.Position.Frame.Origin}"))}] env {tr.CollisionInfo.CollidedWithEnvironment}");
        }
        var e = body.Position.Frame.Origin;
        Console.WriteLine($"RUN {line} => {e.X:0.0000} {e.Y:0.0000} {e.Z:0.0000} {body.CurCell?.ID:X8} travelled {travelled:0.00} null {blocked} state {body.TransientState}");
        Cleanup(body, null, null);
      }
      return;
    }
    if (mode == "hmap") {
      var lb = Convert.ToUInt32(args[1], 16);
      float x0 = float.Parse(args[2]), x1 = float.Parse(args[3]), y0 = float.Parse(args[4]), y1 = float.Parse(args[5]), st = float.Parse(args[6]);
      Console.Write("      ");
      for (var x = x0; x <= x1 + 1e-3; x += st) Console.Write($"{x,6:0.0}");
      Console.WriteLine();
      for (var y = y1; y >= y0 - 1e-3; y -= st) {
        Console.Write($"{y,6:0.0}");
        for (var x = x0; x <= x1 + 1e-3; x += st) {
          var col = Column(lb, x, y).Where(c => c.lo < 4).Select(c => c.lo).OrderBy(z => z).ToList();
          Console.Write(col.Count == 0 ? "     ." : $"{string.Join("/", col.Select(z => z.ToString("0.0"))),6}");
        }
        Console.WriteLine();
      }
      return;
    }
    if (mode == "probe") {
      var lb = Convert.ToUInt32(args[1], 16);
      var info = DatManager.CellDat.ReadFromDat<ACE.DatLoader.FileTypes.LandblockInfo>((lb << 16) | 0xFFFE);
      for (var i = 2; i + 1 < args.Length; i += 2) {
        var x = float.Parse(args[i]); var y = float.Parse(args[i + 1]);
        Console.WriteLine($"-- column ({x},{y})");
        for (uint c = 0x100; c < 0x100 + info.NumCells; c++) {
          var env = LScape.get_landcell((lb << 16) | c) as ACE.Server.Physics.Common.EnvCell;
          if (env == null) continue;
          float? lo = null, hi = null;
          for (var z = -30f; z <= 20f; z += 0.1f) if (env.point_in_cell(new Vector3(x, y, z))) { lo ??= z; hi = z; }
          if (lo != null) Console.WriteLine($"  cell {(lb << 16) | c:X8} z {lo:0.0}..{hi:0.0}");
        }
      }
      return;
    }
    if (mode == "scan") {
      var lb = Convert.ToUInt32(args[1], 16);
      var setupS = Convert.ToUInt32(args[2], 16); var scaleS = float.Parse(args[3]);
      var info = DatManager.CellDat.ReadFromDat<ACE.DatLoader.FileTypes.LandblockInfo>((lb << 16) | 0xFFFE);
      Console.WriteLine($"numcells {info.NumCells:X}");
      var rnd = new Random(7);
      int nearMissFarHit = 0, nearMiss = 0, nearHit = 0, configs = 0;
      for (uint c = 0x100; c < 0x100 + info.NumCells; c += 1) {
        var cellId = (lb << 16) | c;
        var env = LScape.get_landcell(cellId) as ACE.Server.Physics.Common.EnvCell;
        if (env == null) continue;
        var pts = new List<Vector3>();
        for (var x = -12f; x <= 12f; x += 1f) for (var y = -12f; y <= 12f; y += 1f) for (var z = -8f; z <= 8f; z += 0.5f) {
          var pt = env.Pos.Frame.Origin + new Vector3(x, y, z);
          if (env.point_in_cell(pt)) pts.Add(pt);
        }
        if (pts.Count == 0) continue;
        var minZ = pts.Min(q => q.Z);
        var floor = pts.Where(q => q.Z < minZ + 0.6f).ToList();
        for (var k = 0; k < Math.Min(3, floor.Count); k++) {
          var o = floor[rnd.Next(floor.Count)];
          siteCache["X"] = o; siteCell = cellId;
          for (var b = 0; b < 360; b += 30) {
            var res = new Dictionary<float, (bool hit, bool valid, string r)>();
            foreach (var d in new[] { 1.4f, 1.6f, 1.9f, 2.4f, 3.0f, 4.0f }) {
              var r = Shot(setupS, scaleS, d, b, "X");
              var hit = r.Contains("OnCollideObject");
              var valid = r.Contains("realD=") && !r.Contains("setup failed");
              res[d] = (hit, valid, r);
            }
            // a config counts when the far shots (3, 4 m) hit, i.e. the line is open, and the target sits where we asked
            if (!res[3.0f].hit || !res[4.0f].hit) continue;
            configs++;
            foreach (var d in new[] { 1.4f, 1.6f, 1.9f, 2.4f }) {
              if (!res[d].valid) continue;
              if (res[d].hit) nearHit++; else { nearMiss++; Console.WriteLine($"MISS cell={cellId:X8} o={o} brg={b} D={d} :: {res[d].r}"); }
            }
          }
        }
      }
      Console.WriteLine($"configs(far shots hit)={configs} near hits={nearHit} near misses={nearMiss}");
      return;
    }
    if (mode == "one") { Verbose = true; Console.WriteLine(Shot(Convert.ToUInt32(args[2], 16), float.Parse(args[3]), float.Parse(args[4]), float.Parse(args[5]), args[1])); return; }
    var site = args.Length > 1 ? args[1] : "out";
    foreach (var (name, setup, scale) in new[] { ("skeleton", 0x02000059u, 1.0f), ("armoredillo", 0x02000004u, 0.8f) }) {
      Console.WriteLine($"== {name} at {site}");
      for (var d = 0.6f; d <= 3.51f; d += 0.1f) {
        foreach (var bearing in new[] { 0f, 37f, 90f, 200f }) {
          var r = Shot(setup, scale, d, bearing, site);
          Console.WriteLine($"{name} D={d:0.0} brg={bearing,3} {r}"); Console.Out.Flush();
        }
      }
    }
  }

  static Dictionary<(uint, float, float), List<(uint cell, float lo, float hi)>> columnCache = new();
  static List<(uint cell, float lo, float hi)> Column(uint lb, float x, float y) {
    if (columnCache.TryGetValue((lb, x, y), out var hit)) return hit;
    return columnCache[(lb, x, y)] = ColumnUncached(lb, x, y);
  }
  static List<(uint cell, float lo, float hi)> ColumnUncached(uint lb, float x, float y) {
    var info = DatManager.CellDat.ReadFromDat<ACE.DatLoader.FileTypes.LandblockInfo>((lb << 16) | 0xFFFE);
    var res = new List<(uint, float, float)>();
    for (uint c = 0x100; c < 0x100 + info.NumCells; c++) {
      var env = LScape.get_landcell((lb << 16) | c) as ACE.Server.Physics.Common.EnvCell;
      if (env == null) continue;
      float? lo = null, hi = null;
      for (var z = -30f; z <= 20f; z += 0.05f) if (env.point_in_cell(new Vector3(x, y, z))) { lo ??= z; hi = z; }
      if (lo != null) res.Add(((lb << 16) | c, lo.Value, hi.Value));
    }
    return res;
  }
  // floor (cell, z) at x,y just below `nearZ`
  static (uint cell, float z)? FloorAt(uint lb, float x, float y, float nearZ) {
    var col = Column(lb, x, y).Where(c => c.lo <= nearZ + 0.6f).OrderByDescending(c => c.lo).ToList();
    if (col.Count == 0) return null;
    return (col[0].cell, col[0].lo);
  }
  public static (uint cell, Vector3 pos)? TargetOverride;
  static (uint cell, Vector3 pos) Site(string site) {
    if (site == "out") {
      // Holtburg fields: landblock A9B4, open ground
      var p = new ACE.Entity.Position(0xA9B40019, 84f, 84f, 100f, 0, 0, 0, 1);
      var z = p.GetTerrainZ();
      return (0xA9B40000 | 0x19, new Vector3(84f, 84f, z));
    } else {
      if (site == "X") return (siteCell, siteCache["X"]);
      var cellId = Convert.ToUInt32(site, 16);
      if (siteCache.TryGetValue(site, out var c)) return (cellId, c);
      var env = (ACE.Server.Physics.Common.EnvCell)LScape.get_landcell(cellId);
      var pts = new List<Vector3>();
      for (var x = -15f; x <= 15f; x += 0.5f) for (var y = -15f; y <= 15f; y += 0.5f) for (var z = -6f; z <= 6f; z += 0.5f) {
        var pt = env.Pos.Frame.Origin + new Vector3(x, y, z);
        if (env.point_in_cell(pt)) pts.Add(pt);
      }
      var minZ = pts.Min(q => q.Z);
      var floor = pts.Where(q => q.Z < minZ + 0.6f).ToList();
      var cen = new Vector3(floor.Average(q => q.X), floor.Average(q => q.Y), minZ);
      Console.WriteLine($"cell {cellId:X8}: {pts.Count} pts, floor pts {floor.Count}, centre {cen}, x[{floor.Min(q=>q.X)},{floor.Max(q=>q.X)}] y[{floor.Min(q=>q.Y)},{floor.Max(q=>q.Y)}]");
      siteCache[site] = cen;
      return (cellId, cen);
    }
  }

  static string Shot(uint setup, float scale, float d, float bearingDeg, string site) {
    Rec.Events.Clear();
    var (cell, origin) = Site(site);
    var casterWo = Uninit<Player>();
    var targetWo = Uninit<Creature>();
    var caster = Creature(0x02000001, 1.0f, casterWo, PhysicsState.ReportCollisions | PhysicsState.Gravity | PhysicsState.EdgeSlide);
    var target = Creature(setup, scale, targetWo, PhysicsState.ReportCollisions | PhysicsState.Gravity);
    var rad = bearingDeg * MathF.PI / 180f;
    var dir = new Vector3(MathF.Sin(rad), MathF.Cos(rad), 0);
    var cpos = new PPos(cell, new AFrame(origin + new Vector3(0, 0, 0.05f), Quaternion.Identity));
    var tpos = new PPos(cell, new AFrame(origin + dir * d + new Vector3(0, 0, 0.05f), Quaternion.Identity));
    if (TargetOverride != null) {
      tpos = new PPos(TargetOverride.Value.cell, new AFrame(TargetOverride.Value.pos + new Vector3(0, 0, 0.05f), Quaternion.Identity));
      target.Position.ObjCellID = TargetOverride.Value.cell;
    }
    if (FollowFloor) {
      var tp = origin + dir * d;
      var f = FloorAt(cell >> 16, tp.X, tp.Y, origin.Z + 0.3f);
      if (f == null) return "no floor for target";
      tpos = new PPos(f.Value.cell, new AFrame(new Vector3(tp.X, tp.Y, f.Value.z + 0.05f), Quaternion.Identity));
      target.Position.ObjCellID = f.Value.cell;
    }
    caster.Position.ObjCellID = cell; target.Position.ObjCellID = cell;
    var okC = caster.enter_world(cpos);
    var okT = target.enter_world(tpos);
    if (!okC || !okT) { Cleanup(caster, target, null); return $"setup failed caster={okC} target={okT}"; }
    Rec.Events.Clear();
    V($"caster cell={caster.CurCell?.ID:X8} pos={caster.Position.Frame.Origin} contact={caster.TransientState}");
    V($"target cell={target.CurCell?.ID:X8} pos={target.Position.Frame.Origin}");
    var realD = (target.Position.Frame.Origin - caster.Position.Frame.Origin);
    var realDist = new Vector2(realD.X, realD.Y).Length();

    // ---- ACE CalculatePreOffset / CalculateProjectileOrigins / Velocity (Bolt, one projectile, CreateOffset 0) ----
    const float ProjHeight = 2.0f / 3.0f;
    var projRadius = 0.1f; // setup 0x0200040D spheres[0].Radius * scale 1
    var startPos = new PPos(caster.Position); startPos.Frame.Origin.Z += caster.GetHeight() * ProjHeight;
    var endPos = new PPos(target.Position); endPos.Frame.Origin.Z += target.GetHeight() * ProjHeight;
    var globOffset = startPos.GetOffset(endPos);
    var rotateA = Quaternion.CreateFromAxisAngle(Vector3.UnitZ, (float)Math.Atan2(globOffset.X, globOffset.Y));
    var localDir = Vector3.Normalize(Vector3.Transform(globOffset, rotateA));
    var radsumPre = caster.GetPhysicsRadius() + projRadius;
    var preOffset = new Vector3(0, 0, caster.GetHeight() * ProjHeight) + (localDir * radsumPre - Vector3.UnitY * radsumPre);
    var radsum = caster.GetPhysicsRadius() * 2.0f + projRadius * 2.0f;
    var cylDist = (float)PPos.CylinderDistance(caster.GetRadius(), caster.GetHeight(), caster.Position, target.GetRadius(), target.GetHeight(), target.Position);
    if (cylDist < 0.6f) radsum = caster.GetPhysicsRadius() + projRadius;
    var baseOffset = new Vector3(0, radsum, 0) + preOffset;
    var qDir = caster.Position.GetOffset(target.Position);
    var rotate = Quaternion.CreateFromAxisAngle(Vector3.UnitZ, (float)Math.Atan2(-qDir.X, qDir.Y));
    var spawn = caster.Position.Frame.Origin + Vector3.Transform(baseOffset, rotate);
    var aim = target.Position.Frame.Origin + new Vector3(0, 0, target.GetHeight() * ProjHeight);
    var vel = Vector3.Normalize(aim - spawn) * 15f;
    if (TargetVel != Vector3.Zero) {
      // ACE CalculateProjectileVelocity, IsTracking: lateral ballistic solve against the target's CachedVelocity (gravity 0)
      var tv = Vector3.Transform(TargetVel, rotate);
      if (ACE.Server.Physics.Trajectory.solve_ballistic_arc_lateral(spawn, 15f, aim, tv, 0f, out var fv, out var tt, out var ip) && fv != Vector3.Zero) vel = fv;
      V($"tracking: tv={tv} vel={vel}");
    }

    // ---- projectile ----
    var spWo = Uninit<SpellProjectile>(); keep.Add(spWo);
    var sp = PhysicsObj.makeObject(0x0200040D, nextGuid, true);
    var g = new ObjectGuid(nextGuid++); SetGuid(spWo, g);
    sp.set_object_guid(g);
    sp.set_weenie_obj(Weenie(spWo));
    SetPhys(spWo, sp);
    sp.State = PhysicsState.ReportCollisions | PhysicsState.Missile | PhysicsState.AlignPath | PhysicsState.PathClipped | PhysicsState.LightingOn | PhysicsState.Inelastic;
    var spPos = new PPos(cell, new AFrame(spawn, Quaternion.Identity));
    sp.Position.Frame.Origin = spawn;
    sp.Velocity = vel;
    sp.ProjectileTarget = target;
    sp.Position.Frame.set_vector_heading(Vector3.Normalize(vel));
    spPos.Frame.Orientation = sp.Position.Frame.Orientation;
    sp.set_active(true);
    sp.Position.ObjCellID = cell;
    var entered = sp.enter_world(spPos);
    var entryEvents = string.Join(";", Rec.Events); Rec.Events.Clear();
    var gap = Vector3.Distance(spawn, target.Position.Frame.Origin);
    var cpo = caster.Position.Frame.Origin; var tpo = target.Position.Frame.Origin;
    var info = $"cp=({cpo.X:0.000},{cpo.Y:0.000},{cpo.Z:0.000},{caster.CurCell?.ID:X8}) tp=({tpo.X:0.000},{tpo.Y:0.000},{tpo.Z:0.000},{target.CurCell?.ID:X8}) realD={realDist:0.00} dz={(target.Position.Frame.Origin.Z - caster.Position.Frame.Origin.Z):0.00} cylDist={cylDist:0.00} spawnAhead={new Vector2(spawn.X - caster.Position.Frame.Origin.X, spawn.Y - caster.Position.Frame.Origin.Y).Length():0.00} z={(spawn.Z - caster.Position.Frame.Origin.Z):0.00}";
    if (!entered) { Cleanup(caster, target, sp); return $"{info} | ENTRY FAILED events=[{entryEvents}]"; }
    if (entryEvents.Length > 0) { Cleanup(caster, target, sp); return $"{info} | entry collision [{entryEvents}]"; }
    // IsProjectileVisible (caster is a Creature, not ethereal)
    var vStart = new PPos(sp.Position); var vTarget = new PPos(caster.Position);
    vTarget.Frame.Origin.Z += caster.GetHeight() - sp.GetHeight();
    var prevT = sp.ProjectileTarget; sp.ProjectileTarget = caster;
    var tr = sp.transition(vStart, vTarget, false);
    sp.ProjectileTarget = prevT;
    V($"spawn={spawn} vel={vel} spCell={sp.CurCell?.ID:X8} spPos={sp.Position.Frame.Origin}");
    if (tr != null) V($"vis: objs=[{string.Join(",", tr.CollisionInfo.CollideObject.Select(c => c.ID.ToString("X8")))}] env={tr.CollisionInfo.CollidedWithEnvironment} curpos={tr.SpherePath.CurPos.Frame.Origin} cell={tr.SpherePath.CurPos.ObjCellID:X8}"); else V("vis: transition null");
    var visible = tr != null && tr.CollisionInfo.CollideObject.Any(c => c.ID == caster.ID);
    if (!visible) { Cleanup(caster, target, sp); return $"{info} | NOT VISIBLE -> OnCollideEnvironment (silent)"; }
    // fly
    sp.UpdateTime = PhysicsTimer.CurrentTime;
    var flown = 0.0;
    var start = sp.Position.Frame.Origin;
    for (var i = 0; i < 90 && Rec.Events.Count == 0; i++) {
      Tick(1.0 / 30.0 + 0.0001); flown += 1.0 / 30.0;
      sp.update_object();
      if (sp.CurCell == null) { Rec.Events.Add("left world"); break; }
    }
    var ev = string.Join(";", Rec.Events);
    var moved = Vector3.Distance(start, sp.Position.Frame.Origin);
    Cleanup(caster, target, sp);
    return $"{info} | flight {flown:0.00}s moved {moved:0.00} m -> [{(ev.Length > 0 ? ev : "nothing")}]";
  }

  static void Cleanup(PhysicsObj a, PhysicsObj b, PhysicsObj c) {
    foreach (var p in new[] { a, b, c }) { if (p == null) continue; try { p.leave_world(); } catch { } try { p.DestroyObject(); } catch { } }
  }
}
