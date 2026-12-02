/**
 * A tiny evaluator for the GLSL subset a lighting helper function uses, so a test can run the shipped GLSL text
 * numerically and compare it with its TS reference (instead of pinning the text, which compares the constant
 * with itself). Supported: one function `<type> name( [const in] <type> arg, ... ) { ... }`; statements
 * `float|vec3 x = e;`, `if ( e ) return e;`, `if ( e ) { ... }`, `return e;`; expressions with + - * / (scalar
 * broadcast), unary -, comparisons, && ||, ?:, member access (`light.position`), and the builtins max, min,
 * clamp, mix, abs, length, dot, exp, smoothstep, saturate, vec3. Anything else throws, so an unsupported edit to the
 * GLSL fails the test loudly rather than evaluating wrongly.
 */
export type GVal = number | readonly number[] | { readonly [k: string]: GVal };

type Tok = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  const re = /\s*(?:(\d+\.\d*(?:e[-+]?\d+)?|\.\d+(?:e[-+]?\d+)?|\d+(?:e[-+]?\d+)?)|([A-Za-z_]\w*)|(<=|>=|==|!=|&&|\|\||[-+*/(){}<>?:;,.=!]))/gy;
  let m: RegExpExecArray | null;
  let i = 0;
  src = src.replace(/\/\/.*$/gm, '');
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    re.lastIndex = i;
    m = re.exec(src);
    if (!m) throw new Error(`glslEval: cannot tokenize at '${src.slice(i, i + 20)}'`);
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'id', v: m[2] });
    else out.push({ t: 'op', v: m[3] });
    i = re.lastIndex;
  }
  return out;
}

const isVec = (v: GVal): v is readonly number[] => Array.isArray(v);
const num = (v: GVal): number => { if (typeof v !== 'number') throw new Error('glslEval: expected a float'); return v; };
function zip(a: GVal, b: GVal, f: (x: number, y: number) => number): GVal {
  if (typeof a === 'number' && typeof b === 'number') return f(a, b);
  const av = isVec(a) ? a : null, bv = isVec(b) ? b : null;
  const n = (av ?? bv)!.length;
  if (av && bv && av.length !== bv.length) throw new Error('glslEval: vector size mismatch');
  return Array.from({ length: n }, (_, i) => f(av ? av[i] : num(a), bv ? bv[i] : num(b)));
}
const map = (a: GVal, f: (x: number) => number): GVal => (typeof a === 'number' ? f(a) : (a as readonly number[]).map(f));
const smooth = (e0: number, e1: number, x: number): number => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t); };

const BUILTINS: Record<string, (...a: GVal[]) => GVal> = {
  max: (a, b) => zip(a, b, Math.max),
  min: (a, b) => zip(a, b, Math.min),
  clamp: (a, lo, hi) => zip(zip(a, lo, Math.max), hi, Math.min),
  mix: (a, b, t) => zip(a, zip(zip(a, b, (x, y) => y - x), t, (dy, tt) => dy * tt), (x, y) => x + y),
  abs: (a) => map(a, Math.abs),
  exp: (a) => map(a, Math.exp),
  saturate: (a) => map(a, (x) => Math.min(1, Math.max(0, x))),
  length: (a) => Math.hypot(...(a as number[])),
  dot: (a, b) => (a as number[]).reduce((s, x, i) => s + x * (b as number[])[i], 0),
  smoothstep: (e0, e1, x) => map(x, (v) => smooth(num(e0), num(e1), v)),
  vec3: (...a) => (a.length === 1 ? [num(a[0]), num(a[0]), num(a[0])] : a.map(num)),
};

class Return { constructor(readonly v: GVal) {} }

/** Compile the single GLSL function in `src`; call the result with its arguments in declaration order. */
export function glslFunction(src: string): (...args: GVal[]) => GVal {
  const toks = tokenize(src);
  let i = 0;
  const peek = (o = 0): Tok | undefined => toks[i + o];
  const isOp = (v: string, o = 0): boolean => { const t = peek(o); return !!t && t.t === 'op' && t.v === v; };
  const eat = (v?: string): Tok => { const t = toks[i++]; if (!t || (v !== undefined && t.v !== v)) throw new Error(`glslEval: expected '${v}' got '${t?.v}'`); return t; };
  // Header.
  eat(); const name = eat().v; eat('(');
  const params: string[] = [];
  while (!isOp(')')) {
    while (peek()?.t === 'id' && peek(1)?.t === 'id') eat(); // qualifiers and the type
    params.push(eat().v as string);
    if (isOp(',')) eat(',');
  }
  eat(')');
  if (typeof name !== 'string') throw new Error('glslEval: no function name');

  type Env = Map<string, GVal>;
  type Expr = (env: Env) => GVal;
  type Stmt = (env: Env) => void;
  const PREC: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '>': 4, '<=': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6 };
  const binop = (op: string, a: GVal, b: GVal): GVal => {
    switch (op) {
      case '+': return zip(a, b, (x, y) => x + y);
      case '-': return zip(a, b, (x, y) => x - y);
      case '*': return zip(a, b, (x, y) => x * y);
      case '/': return zip(a, b, (x, y) => x / y);
      case '<': return num(a) < num(b) ? 1 : 0;
      case '>': return num(a) > num(b) ? 1 : 0;
      case '<=': return num(a) <= num(b) ? 1 : 0;
      case '>=': return num(a) >= num(b) ? 1 : 0;
      case '==': return num(a) === num(b) ? 1 : 0;
      case '!=': return num(a) !== num(b) ? 1 : 0;
      case '&&': return num(a) && num(b) ? 1 : 0;
      case '||': return num(a) || num(b) ? 1 : 0;
    }
    throw new Error(`glslEval: operator ${op}`);
  };
  function primary(): Expr {
    const t = eat();
    let e: Expr;
    if (t.t === 'num') { const v = t.v; e = () => v; }
    else if (t.t === 'op' && t.v === '(') { const inner = expr(); eat(')'); e = inner; }
    else if (t.t === 'op' && t.v === '-') { const a = unaryOperand(); e = (env) => map(a(env), (x) => -x); }
    else if (t.t === 'id' && isOp('(')) {
      const fn = BUILTINS[t.v];
      if (!fn) throw new Error(`glslEval: unsupported function ${t.v}`);
      eat('(');
      const args: Expr[] = [];
      while (!isOp(')')) { args.push(expr()); if (isOp(',')) eat(','); }
      eat(')');
      e = (env) => fn(...args.map((a) => a(env)));
    } else if (t.t === 'id') { const n = t.v; e = (env) => { if (!env.has(n)) throw new Error(`glslEval: unknown name ${n}`); return env.get(n)!; }; }
    else throw new Error(`glslEval: unexpected '${t.v}'`);
    while (isOp('.')) { eat('.'); const f = eat().v as string; const base = e; e = (env) => { const o = base(env) as Record<string, GVal>; if (!(f in o)) throw new Error(`glslEval: no member ${f}`); return o[f]; }; }
    return e;
  }
  function unaryOperand(): Expr { return primary(); }
  function binary(minPrec: number): Expr {
    let left = primary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'op' || !(t.v in PREC) || PREC[t.v] < minPrec) return left;
      eat();
      const right = binary(PREC[t.v] + 1);
      const l = left, op = t.v;
      left = (env) => binop(op, l(env), right(env));
    }
  }
  function expr(): Expr {
    const cond = binary(1);
    if (!isOp('?')) return cond;
    eat('?'); const a = expr(); eat(':'); const b = expr();
    return (env) => (num(cond(env)) ? a(env) : b(env));
  }
  function statement(): Stmt {
    const t = peek()!;
    if (t.t === 'id' && t.v === 'return') { eat(); const e = expr(); eat(';'); return (env) => { throw new Return(e(env)); }; }
    if (t.t === 'id' && t.v === 'if') {
      eat(); eat('('); const c = expr(); eat(')');
      const body = isOp('{') ? block() : statement();
      return (env) => { if (num(c(env))) body(env); };
    }
    if (t.t === 'id' && (t.v === 'float' || t.v === 'vec3')) {
      eat(); const n = eat().v as string; eat('='); const e = expr(); eat(';');
      return (env) => { env.set(n, e(env)); };
    }
    throw new Error(`glslEval: unsupported statement at '${t.v}'`);
  }
  function block(): Stmt {
    eat('{');
    const body: Stmt[] = [];
    while (!isOp('}')) body.push(statement());
    eat('}');
    return (env) => { for (const s of body) s(env); };
  }
  const body = block();
  return (...args: GVal[]) => {
    const env: Env = new Map(params.map((p, k) => [p, args[k]]));
    try { body(env); } catch (e) { if (e instanceof Return) return e.v; throw e; }
    throw new Error(`glslEval: ${name} fell off its end`);
  };
}
