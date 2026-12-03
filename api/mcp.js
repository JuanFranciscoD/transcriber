// api/mcp.js — Servidor MCP (Streamable HTTP, sin estado) de Transcribeme.
// Herramienta única: transcribir_audio. Requiere el header
// Authorization: Bearer <MCP_TOKEN>.

export const config = { api: { bodyParser: { sizeLimit: '4mb' } }, maxDuration: 120 };

const GROQ_KEY  = process.env.GROQ_API_KEY;
const MCP_TOKEN = process.env.MCP_TOKEN;
const PROTOCOL  = '2025-06-18';

const TOOLS = [{
  name: 'transcribir_audio',
  description: 'Transcribe un audio o nota de voz en español y devuelve la transcripción con un resumen breve. Pasá audio_url (URL pública o firmada del archivo) o audio_base64.',
  inputSchema: {
    type: 'object',
    properties: {
      audio_url:    { type: 'string', description: 'URL descargable del audio (ogg, opus, mp3, m4a, wav, webm, mp4).' },
      audio_base64: { type: 'string', description: 'Audio en base64, si no hay URL. Máximo unos 3 MB.' },
      mime_type:    { type: 'string', description: 'Tipo del audio, por ejemplo audio/ogg. Opcional.' },
      resumen:      { type: 'boolean', description: 'Incluir resumen. Por defecto true.' },
    },
  },
}];

const EXT = { 'audio/ogg': 'ogg', 'audio/opus': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm', 'video/mp4': 'mp4', 'video/webm': 'webm' };

function rpc(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcErr(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

async function transcribir({ audio_url, audio_base64, mime_type, resumen = true }) {
  let buf, mime = (mime_type || '').split(';')[0].trim().toLowerCase();
  if (audio_url) {
    const r = await fetch(audio_url);
    if (!r.ok) throw new Error(`No pude descargar el audio (HTTP ${r.status}).`);
    buf = await r.arrayBuffer();
    if (!mime) mime = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  } else if (audio_base64) {
    buf = Buffer.from(audio_base64.replace(/^data:[^,]+,/, ''), 'base64');
  } else {
    throw new Error('Falta audio_url o audio_base64.');
  }
  if (!EXT[mime]) mime = 'audio/ogg';

  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), `audio.${EXT[mime]}`);
  form.append('model', 'whisper-large-v3-turbo');
  form.append('language', 'es');
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0');
  const w = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST', headers: { Authorization: `Bearer ${GROQ_KEY}` }, body: form,
  });
  if (!w.ok) throw new Error('Error de Whisper: ' + (await w.text()).slice(0, 300));
  const wd = await w.json();
  const texto = (wd.text || '').trim();
  const dur = wd.duration ? Math.round(wd.duration) : null;
  if (!texto) return 'No se detectó voz en el audio.';
  if (!resumen || texto.length < 200) return texto;

  let res = '';
  try {
    const l = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GROQ_KEY}` },
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b', max_tokens: 400,
        messages: [{ role: 'user', content: 'Resumí esta transcripción en español en 3 a 5 viñetas cortas, sin introducción:\n\n' + texto }],
      }),
    });
    const ld = await l.json();
    res = ld.choices?.[0]?.message?.content?.trim() || '';
  } catch { /* si falla el resumen, se devuelve solo la transcripción */ }

  return (res ? `Resumen:\n${res}\n\n` : '') + `Transcripción${dur ? ` (${dur}s)` : ''}:\n${texto}`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json(rpcErr(null, -32000, 'Usá POST.'));
  }
  if (!MCP_TOKEN || req.headers.authorization !== `Bearer ${MCP_TOKEN}`) {
    return res.status(401).json(rpcErr(null, -32001, 'No autorizado.'));
  }

  const msg = req.body || {};
  const { id, method, params } = msg;
  if (id === undefined || id === null) return res.status(202).end(); // notificaciones

  try {
    if (method === 'initialize') {
      return res.json(rpc(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'transcribeme', version: '1.0.0' },
      }));
    }
    if (method === 'ping') return res.json(rpc(id, {}));
    if (method === 'tools/list') return res.json(rpc(id, { tools: TOOLS }));
    if (method === 'tools/call') {
      if (params?.name !== 'transcribir_audio') return res.json(rpcErr(id, -32602, 'Herramienta desconocida.'));
      try {
        const text = await transcribir(params.arguments || {});
        return res.json(rpc(id, { content: [{ type: 'text', text }] }));
      } catch (e) {
        return res.json(rpc(id, { content: [{ type: 'text', text: e.message }], isError: true }));
      }
    }
    return res.json(rpcErr(id, -32601, 'Método no soportado.'));
  } catch (e) {
    return res.status(500).json(rpcErr(id, -32603, e.message));
  }
}
