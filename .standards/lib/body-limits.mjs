// Managed file. Edit it in sirloinbh/project-standards scripts/lib/
// Compares the body limits the API declares in its code with the ones its nginx allows (#1821). A smaller nginx limit
// answers 413 before the API sees the request, and neither the API tests nor the Vite e2e run pass nginx.
// Copied into each app as .standards/lib/body-limits.mjs, so it uses nothing outside this file.

const MB = 1024 * 1024;
const UNITS = { b: 1, kb: 1024, mb: MB, gb: 1024 * MB };

/** The limits of frontend/nginx.conf in MB: { api, large: [{ path, mb }] }, where mb is the largest body the API may accept there. */
export function nginxBodyLimits(conf) {
  const blocks = [...conf.matchAll(/^ {2}location (= )?(\/api\/\S*) \{\n([\s\S]*?)\n {2}\}/gm)];
  const size = (body) => Number(/^\s*client_max_body_size (\d+)m;/m.exec(body)?.[1] ?? 1);
  const api = blocks.find((b) => !b[1] && b[2] === '/api/');
  return { api: api ? size(api[3]) : 1, large: blocks.filter((b) => b[1]).map((b) => ({ path: b[2], mb: size(b[3]) - 1 })) };
}

// Number of bytes of a limit expression: a number, '10mb', a product or sum, a constant, or `${CONSTANT}mb`. null when it is anything else.
function bytesOf(expression, constants, depth = 0) {
  const text = expression.trim().replace(/\s+as const$/, '');
  if (depth > 5) return null;
  const quoted = /^(['"`])(.*)\1$/s.exec(text);
  if (quoted) {
    let known = true;
    const value = quoted[2].replace(/\$\{\s*(\w+)\s*\}/g, (_, name) => {
      const inner = constants.get(name);
      const number = inner === undefined ? null : bytesOf(inner, constants, depth + 1);
      if (number === null) known = false;
      return String(number);
    });
    const size = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(value);
    return known && size ? Number(size[1]) * UNITS[(size[2] ?? 'b').toLowerCase()] : null;
  }
  let total = 0;
  for (const term of text.split('+')) {
    let product = 1;
    for (const factor of term.split('*').map((f) => f.trim())) {
      if (/^[\d_]+(\.\d+)?$/.test(factor)) product *= Number(factor.replaceAll('_', ''));
      else {
        const inner = /^\w+$/.test(factor) ? constants.get(factor) : undefined;
        const number = inner === undefined ? null : bytesOf(inner, constants, depth + 1);
        if (number === null) return null;
        product *= number;
      }
    }
    total += product;
  }
  return total;
}

/** Every `limit` given to an express body parser and every multer `fileSize`: [{ at, expression, bytes }], bytes null when it cannot be read from the code. */
export function declaredBodyLimits(sources) {
  const constants = (text) => new Map([...text.matchAll(/^(?:export )?const (\w+)(?:: \w+)? =\s*([^;]+);/gm)].map((m) => [m[1], m[2]]));
  const everywhere = new Map(sources.flatMap((s) => [...constants(s.text)]));
  return sources.flatMap((source) => {
    const own = new Map([...everywhere, ...constants(source.text)]);
    const found = (index, expression) => ({ at: `${source.file}:${source.text.slice(0, index).split('\n').length}`, expression, bytes: bytesOf(expression, own) });
    const files = /from ['"]multer['"]/.test(source.text) ? [...source.text.matchAll(/\bfileSize:\s*([^,}\n]+)/g)].map((m) => found(m.index, m[1].trim())) : [];
    const parsers = [...source.text.matchAll(/\bexpress\.(?:json|raw|text|urlencoded)\(\s*\{([\s\S]*?)\}\s*\)/g)].flatMap((m) => {
      if (/^[ \t]*(\/\/|\*)/.test(source.text.slice(source.text.lastIndexOf('\n', m.index) + 1))) return []; // an example in a comment
      const limit = /\blimit(?::\s*((?:[^,\n`]|`[^`]*`)+)|(?=\s*[,}]|\s*$))/.exec(m[1]);
      if (!limit) return [];
      return [found(m.index, (limit[1] ?? 'limit').trim())];
    });
    return [...parsers, ...files];
  });
}

/** { problems, warnings } for the body limits of one app. sources: [{ file, text }] of backend/src. */
export function checkBodyLimits(sources, conf) {
  const nginx = nginxBodyLimits(conf);
  const problems = [];
  const warnings = [];
  const allowed = [`${nginx.api} MB on /api/`, ...nginx.large.map((l) => `${l.mb} MB on ${l.path}`)].join(', ');
  for (const { at, expression, bytes } of declaredBodyLimits(sources)) {
    if (bytes === null) warnings.push(`${at}: the body limit ${expression} cannot be read from the code, so it is not compared with frontend/nginx.conf (project-standards#1821).`);
    // A large path is matched by its size: a 6 MB route must not pass because another path allows 100 MB.
    else if (bytes > nginx.api * MB && !nginx.large.some((l) => l.mb === Math.ceil(bytes / MB)))
      problems.push(`${at}: the API accepts ${Number((bytes / MB).toFixed(2))} MB, but nginx allows ${allowed}, so it answers 413 first. Set service.apiBodyMb or service.largeBodies in registry/projects.json (project-standards), or change the limit here (project-standards#1821)`);
  }
  return { problems, warnings };
}
