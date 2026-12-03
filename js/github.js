// Acesso ao repositório PRIVADO de dados via API REST do GitHub.

const API = 'https://api.github.com';
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

export class GitHubError extends Error {
  constructor(status, message, diagnostic = {}) {
    super(message || `Erro ${status}`);
    this.name = 'GitHubError';
    this.status = status;
    this.diagnostic = diagnostic;
  }
}

export function parseRepo(input) {
  const clean = String(input || '').trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const [owner, repo, ...rest] = clean.split('/');
  if (rest.length || !OWNER_RE.test(owner || '') || !REPO_RE.test(repo || '') || repo === '.' || repo === '..') {
    return null;
  }
  return { owner, repo };
}

async function request(token, path, { method = 'GET', body, etag } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
  };
  if (body) headers['Content-Type'] = 'application/json';
  if (etag) headers['If-None-Match'] = etag;

  let res;
  try { res = await fetch(API + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  }); } catch {
    throw new GitHubError(0, 'Não foi possível obter uma resposta do GitHub.', { method, path });
  }
  if (res.status === 304) return { notModified: true };
  let json = null;
  try { json = await res.json(); } catch { /* corpo vazio */ }
  if (!res.ok) throw new GitHubError(res.status, json?.message, {
    method, path,
    requestId: res.headers.get('X-GitHub-Request-Id'),
    rateRemaining: res.headers.get('X-RateLimit-Remaining'),
    rateReset: res.headers.get('X-RateLimit-Reset'),
    retryAfter: res.headers.get('Retry-After'),
  });
  return { json, etag: res.headers.get('ETag') };
}

const repoPath = ({ owner, repo }) => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

function base64ToText(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function textToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export const github = {
  async getRepo(token, ref) {
    return (await request(token, repoPath(ref))).json;
  },

  // Retorna { notModified } | { notFound } | { text, sha, etag }
  async getFile(token, ref, path, etag) {
    let res;
    try {
      res = await request(token, `${repoPath(ref)}/contents/${encodeURIComponent(path)}`, { etag });
    } catch (e) {
      if (e.status === 404) return { notFound: true, error: e };
      throw e;
    }
    if (res.notModified) return res;
    const file = res.json;
    let content = file.content;
    if (!content || file.encoding === 'none') {
      // Arquivos > 1 MB: busca pelo blob.
      content = (await request(token, `${repoPath(ref)}/git/blobs/${encodeURIComponent(file.sha)}`)).json.content;
    }
    return { text: base64ToText(content), sha: file.sha, etag: res.etag };
  },

  // Grava o arquivo. "sha" precisa ser o da versão lida (controle de conflito).
  async putFile(token, ref, path, text, sha, message) {
    const body = { message, content: textToBase64(text) };
    if (sha) body.sha = sha;
    const { json } = await request(token, `${repoPath(ref)}/contents/${encodeURIComponent(path)}`, { method: 'PUT', body });
    return json.content.sha;
  },

  async deleteFile(token, ref, path, sha, message) {
    await request(token, `${repoPath(ref)}/contents/${encodeURIComponent(path)}`, {
      method: 'DELETE', body: { message, sha },
    });
  },
};

export function isConflict(e) {
  return e instanceof GitHubError && (e.status === 409 || (e.status === 422 && /sha/i.test(e.message)));
}
