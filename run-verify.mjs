// Ejecutor de aos-verify (spec workflow-verify-reutilizable). Node >= 22, sin dependencias.
// Uso: node run-verify.mjs [--out resultado.json] [--config aos/verify.json]
// Mide `commands` de aos/verify.json (+ aos/verify.d/*.json) y escribe el cuerpo de POST /v1/receipts. Fail-closed: lo que no se pudo medir
// sale en rojo (passed:false), nunca en verde. No imprime entorno ni token.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const sha256 = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const DEFAULT_TIMEOUT_MS = 600_000;
const TAIL_LINES = 200, TAIL_BYTES = 16 * 1024;
/** Cola de la salida: ultimas 200 lineas y como mucho 16 KB. */
export function tailOf(buf) {
  const text = buf.toString('utf8').replace(/\n$/, '');
  let lines = text.split('\n'), cut = false;
  if (lines.length > TAIL_LINES) { lines = lines.slice(-TAIL_LINES); cut = true; }
  let out = lines.join('\n');
  if (Buffer.byteLength(out) > TAIL_BYTES) { out = Buffer.from(out).subarray(-TAIL_BYTES).toString('utf8').replace(/^\uFFFD+/, ''); cut = true; }
  return { text: out, cut };
}
const git = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// Gate partido: `verify.json` + un fragmento por spec en `verify.d/<spec>.json` (solo aporta "commands"), unidos al
// leer. Copia de lib/verify-config.mjs::mergeVerifyFragments (este fichero se publica sin dependencias); la prueba
// test/verify-d-fragmentos.test.mjs comprueba que las dos dan lo mismo. Fail-closed: un fragmento roto es rojo.
export function mergeVerifyFragments(base, fragments) {
  if (!fragments.length) return base;
  const out = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
  const commands = Array.isArray(out.commands) ? [...out.commands] : [];
  const owner = new Map(); // comando -> fragmento que lo declaro: dos specs no pueden reclamar la misma prueba
  for (const { name, data } of [...fragments].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`verify.d/${name}: no es un objeto JSON`);
    const extra = Object.keys(data).filter((k) => k !== 'commands' && !k.startsWith('_'));
    if (extra.length) throw new Error(`verify.d/${name}: clave no admitida (${extra.join(', ')}); un fragmento solo aporta "commands"`);
    if (!Array.isArray(data.commands) || !data.commands.every((c) => typeof c === 'string' && c.trim())) {
      throw new Error(`verify.d/${name}: "commands" debe ser una lista de comandos no vacios`);
    }
    for (const c of data.commands) {
      if (owner.has(c)) throw new Error(`verify.d/${name}: comando repetido con verify.d/${owner.get(c)} (${c})`);
      owner.set(c, name);
      if (!commands.includes(c)) commands.push(c);
    }
  }
  out.commands = commands;
  return out;
}
const fragDir = (config) => path.posix.join(path.posix.dirname(config.replace(/\\/g, '/')), 'verify.d');

function fragmentsFromDisk(cwd, config) {
  const dir = path.join(cwd, fragDir(config));
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((name) => ({ name, raw: readFileSync(path.join(dir, name), 'utf8') }));
}
function fragmentsAtRef(cwd, ref, config) {
  const dir = fragDir(config);
  // solo «la carpeta no existe en esa ref» da []; cualquier otro fallo (ref ilegible, git roto) falla cerrado
  const commit = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
  if (commit.status !== 0) throw new Error(`no se pudo resolver la base ${ref}: ${(commit.stderr || '').trim() || `git salio ${commit.status}`}`);
  const probe = git(['ls-tree', '--name-only', ref, '--', dir], cwd);
  if (probe.status !== 0) throw new Error(`no se pudo listar ${dir} en la base: ${(probe.stderr || '').trim()}`);
  if (!probe.stdout.trim()) return [];
  const ls = git(['ls-tree', '--name-only', `${ref}:${dir}`], cwd);
  if (ls.status !== 0) throw new Error(`no se pudo listar ${dir} en la base: ${(ls.stderr || '').trim()}`);
  return ls.stdout.split('\n').map((s) => s.trim()).filter((f) => f.endsWith('.json')).sort().map((name) => {
    const r = git(['show', `${ref}:${dir}/${name}`], cwd);
    if (r.status !== 0) throw new Error(`no se pudo leer ${dir}/${name} en la base`);
    return { name, raw: r.stdout };
  });
}

// Definicion en disco: verify.json (opcional si hay fragmentos) + verify.d/*.json. Sin ninguno de los dos, el error
// de v1 (`no se pudo leer <config>: ENOENT`): la local tampoco tiene gate. Solo fragmentos = mismo plan que la local.
function definitionFromDisk(cwd, config) {
  let fragments;
  try { fragments = fragmentsFromDisk(cwd, config); }
  catch (e) { return { raw: null, error: `no se pudo leer ${fragDir(config)}: ${e.code || e.message}` }; }
  try { return { raw: readFileSync(path.join(cwd, config), 'utf8'), fragments }; }
  catch (e) {
    if (e.code === 'ENOENT' && fragments.length) return { raw: null, fragments };
    return { raw: null, error: `no se pudo leer ${config}: ${e.code}` };
  }
}

/** Definicion a usar: la de la base si el evento es un PR que cambia el fichero o sus fragmentos (el PR no se mide a si mismo). */
export function resolveDefinition({ cwd, config, env }) {
  let definitionChanged = false;
  if (env.GITHUB_EVENT_NAME === 'pull_request' || env.GITHUB_EVENT_NAME === 'pull_request_target') {
    let base = null;
    try { base = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.base?.sha ?? null; } catch { /* sin evento legible */ }
    if (!base) return { raw: null, definitionChanged: true, error: 'evento de PR sin base.sha: no se puede elegir la definicion' };
    const changed = git(['diff', '--quiet', base, 'HEAD', '--', config, fragDir(config)], cwd);
    if (changed.status === 1) {
      const shown = git(['show', `${base}:${config}`], cwd);
      let fragments;
      try { fragments = fragmentsAtRef(cwd, base, config); }
      catch (e) { return { raw: null, definitionChanged: true, error: e.message }; }
      // la base sin definicion (ni verify.json ni fragmentos: PR que la crea): arranque, se mide con la del PR y se
      // marca (el check nunca sale verde)
      if (shown.status !== 0 && !fragments.length) return { ...definitionFromDisk(cwd, config), definitionChanged: true, bootstrap: true };
      return { raw: shown.status === 0 ? shown.stdout : null, fragments, definitionChanged: true };
    }
    if (changed.status !== 0) return { raw: null, definitionChanged: false, error: `git diff fallo: ${changed.stderr.trim()}` };
  }
  return { ...definitionFromDisk(cwd, config), definitionChanged };
}

// Sin fragmentos el digest es el de siempre (sha256 del verify.json); con ellos, cubre tambien cada fragmento.
const definitionBytes = (def) => (def.fragments?.length
  ? [def.raw ?? '', ...def.fragments.flatMap((f) => [f.name, f.raw])].join('\0') : (def.raw ?? ''));

export function runVerify({ cwd = process.cwd(), config = 'aos/verify.json', env = process.env } = {}) {
  const def = resolveDefinition({ cwd, config, env });
  const sha = env.GITHUB_SHA || git(['rev-parse', 'HEAD'], cwd).stdout.trim();
  const red = (why) => ({ sha, verifyConfigDigest: sha256(definitionBytes(def)), plan: [], passed: false, notMeasured: [why],
    commands: [], definitionChanged: def.definitionChanged, ...(def.bootstrap ? { bootstrap: true } : {}) });
  if (def.error) return red(def.error);
  let cfg = {};
  if (def.raw !== null) { try { cfg = JSON.parse(def.raw); } catch { return red(`${config} no es JSON valido`); } }
  try {
    cfg = mergeVerifyFragments(cfg, (def.fragments || []).map((f) => {
      try { return { name: f.name, data: JSON.parse(f.raw) }; } catch { throw new Error(`verify.d/${f.name} no es JSON valido`); }
    }));
  } catch (e) { return red(e.message); }
  const plan = Array.isArray(cfg.commands) ? cfg.commands : [];
  if (!plan.every((c) => typeof c === 'string' && c.trim())) return red('commands invalido');
  const timeouts = cfg.timeoutsMs && typeof cfg.timeoutsMs === 'object' ? cfg.timeoutsMs : {};
  const commands = plan.map((cmd) => {
    const key = Object.keys(timeouts).find((k) => cmd.includes(k));
    const timeout = Number.isFinite(timeouts[key]) ? timeouts[key] : DEFAULT_TIMEOUT_MS;
    const t0 = Date.now();
    const r = spawnSync(cmd, { cwd, shell: true, encoding: 'buffer', timeout, maxBuffer: 256 * 1024 * 1024, env });
    const out = Buffer.concat([r.stdout ?? Buffer.alloc(0), r.stderr ?? Buffer.alloc(0)]);
    // timeout, señal o fallo de arranque: nunca 0
    const code = typeof r.status === 'number' ? r.status : (r.error?.code === 'ETIMEDOUT' ? 124 : 1);
    const res = { cmd, code, passed: code === 0, durationMs: Date.now() - t0, logDigest: sha256(out) };
    // no enumerable: la salida sirve al log del job y nunca entra en el JSON del recibo
    Object.defineProperty(res, 'output', { value: out });
    return res;
  });
  return { sha, verifyConfigDigest: sha256(definitionBytes(def)), plan, passed: commands.length > 0 && commands.every((c) => c.passed),
    notMeasured: commands.length === 0 ? ['commands vacio'] : [], commands, definitionChanged: def.definitionChanged,
    ...(def.bootstrap ? { bootstrap: true } : {}) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const arg = (n, d) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : d; };
  const result = runVerify({ config: arg('--config', 'aos/verify.json') });
  const out = arg('--out', 'aos-verify-result.json');
  mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  writeFileSync(out, JSON.stringify(result));
  for (const c of result.commands) {
    console.log(`${c.passed ? 'PASS' : 'FAIL'} (${c.code}) ${c.cmd}`);
    if (c.passed || !c.output?.length) continue;
    const { text, cut } = tailOf(c.output);
    console.log(`::group::cola de la salida de: ${c.cmd}`);
    if (cut) console.log(`(salida recortada: solo las ultimas ${TAIL_LINES} lineas / ${TAIL_BYTES / 1024} KB; se recortó el inicio)`);
    console.log(text);
    console.log('::endgroup::');
  }
  console.log(`aos-verify: ${result.passed ? 'verde' : 'rojo'}${result.bootstrap ? ' (arranque: definicion del PR)' : result.definitionChanged ? ' (definicion de la base)' : ''}`);
  process.exit(0); // el rojo se firma: el job decide su estado tras enviar el recibo
}
