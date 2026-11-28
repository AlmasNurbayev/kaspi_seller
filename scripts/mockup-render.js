// Мини-рендер .dc.html холста в статичный HTML: sc-for, sc-if, {{holes}}, dc-import.
// usage: node dcrender.js <srcDir> <dstDir> '<json map Name->outName>'
const fs = require('fs');
const path = require('path');
const [srcDir, dstDir, mapJson] = process.argv.slice(2);
const names = JSON.parse(mapJson);

class DCLogic {
  constructor(props) { this.props = props || {}; this.state = this.state || {}; }
  setState(s) { this.state = Object.assign({}, this.state, typeof s === 'function' ? s(this.state) : s); }
  forceUpdate() {}
}

function parseFile(name) {
  const t = fs.readFileSync(path.join(srcDir, name + '.dc.html'), 'utf8');
  const title = (t.match(/<title>([\s\S]*?)<\/title>/) || [, name])[1];
  const xdc = t.match(/<x-dc>([\s\S]*)<\/x-dc>/)[1];
  const helmet = (xdc.match(/<helmet>([\s\S]*?)<\/helmet>/) || [, ''])[1];
  const body = xdc.replace(/<helmet>[\s\S]*?<\/helmet>/, '');
  const code = (t.match(/<script type="text\/x-dc"[^>]*>([\s\S]*?)<\/script>/) || [, 'class Component extends DCLogic { renderVals(){ return {}; } }'])[1];
  const Cls = new Function('DCLogic', code + '\n;return Component;')(DCLogic);
  return { title, helmet, body, Cls };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function lookup(expr, scope) {
  const e = expr.trim();
  if (e === 'true') return true;
  if (e === 'false') return false;
  if (e === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(e)) return Number(e);
  if (/^'.*'$/.test(e) || /^".*"$/.test(e)) return e.slice(1, -1);
  let v = scope;
  for (const k of e.split('.')) { if (v == null) return undefined; v = v[k]; }
  return v;
}

function attrs(s) {
  const out = {};
  const re = /([\w:-]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[2];
  return out;
}

function substitute(s, scope) {
  // события — убрать
  s = s.replace(/\s+on[A-Z]\w*="\{\{[^}]*\}\}"/g, '');
  // атрибут целиком из дырки
  s = s.replace(/(\s)([\w:-]+)="\{\{([^}]*)\}\}"/g, (all, sp, a, ex) => {
    const v = lookup(ex, scope);
    if (v === false || v == null || typeof v === 'function') return '';
    if (v === true) return `${sp}${a}`;
    return `${sp}${a}="${esc(v)}"`;
  });
  // остальные дырки — строкой
  return s.replace(/\{\{([^}]*)\}\}/g, (all, ex) => {
    const v = lookup(ex, scope);
    return v == null || v === false || typeof v === 'function' ? '' : esc(v);
  });
}

function findClose(s, tag, from) {
  const re = new RegExp(`<${tag}[\\s>]|</${tag}>`, 'g');
  re.lastIndex = from;
  let depth = 1, m;
  while ((m = re.exec(s))) {
    if (m[0].startsWith('</')) { if (--depth === 0) return m.index; }
    else depth++;
  }
  throw new Error('unclosed ' + tag);
}

const extraHead = new Set();

function expand(s, scope) {
  let out = '';
  let i = 0;
  const re = /<(sc-for|sc-if|dc-import)\b([^>]*)>/g;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(s))) {
    out += substitute(s.slice(i, m.index), scope);
    const tag = m[1], a = attrs(m[2]);
    const bodyStart = m.index + m[0].length;
    const closeAt = findClose(s, tag, bodyStart);
    const inner = s.slice(bodyStart, closeAt);
    if (tag === 'sc-for') {
      const list = lookup(a.list.replace(/^\{\{|\}\}$/g, ''), scope) || [];
      list.forEach((item, idx) => { out += expand(inner, Object.assign({}, scope, { [a.as]: item, $index: idx })); });
    } else if (tag === 'sc-if') {
      if (lookup(a.value.replace(/^\{\{|\}\}$/g, ''), scope)) out += expand(inner, scope);
    } else {
      const props = {};
      for (const [k, v] of Object.entries(a)) {
        if (k === 'name' || k.startsWith('hint-')) continue;
        const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        const whole = v.match(/^\{\{([^}]*)\}\}$/);
        props[camel] = whole ? lookup(whole[1], scope) : substitute(v, scope);
      }
      out += renderComponent(a.name, props, true);
    }
    i = closeAt + `</${tag}>`.length;
    re.lastIndex = i;
  }
  return out + substitute(s.slice(i), scope);
}

function renderComponent(name, props, child) {
  const f = parseFile(name);
  if (child) for (const st of f.helmet.match(/<style>[\s\S]*?<\/style>/g) || []) extraHead.add(st.replace(/body\{margin:0\}/, ''));
  const inst = new f.Cls(props);
  if (!inst.props) inst.props = props;
  return expand(f.body, inst.renderVals());
}

for (const [name, out] of Object.entries(names)) {
  extraHead.clear();
  const f = parseFile(name);
  let html = renderComponent(name, {}, false);
  for (const [n, o] of Object.entries(names)) html = html.split(`"${n}.dc.html"`).join(`"${o}.html"`);
  html = html.replace(/href="[A-Za-z]+\.dc\.html"/g, 'href="#"');
  const doc = `<!doctype html>\n<html lang="ru">\n<head>\n<meta charset="utf-8">\n<title>${f.title} — эскиз</title>\n${f.helmet.trim()}\n${[...extraHead].join('\n')}\n</head>\n<body>\n${html.trim()}\n</body>\n</html>\n`;
  fs.writeFileSync(path.join(dstDir, out + '.html'), doc);
  console.log(out);
}
