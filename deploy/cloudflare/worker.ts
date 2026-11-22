import { ICON_192_BASE64, ICON_512_BASE64, MOBILE_HTML, MOBILE_SW } from './generated-assets';

interface Env {
  DB: D1Database;
  CORK_SYNC_TOKEN: string;
}

const PROJECT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const VALID_OP_TYPES = new Set([
  'ADD_TASK',
  'UPDATE_TASK',
  'COMPLETE_TASK',
  'DELETE_TASK',
  'ADD_CATEGORY',
]);

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="8" fill="#5e6ad2"/>
  <rect x="6" y="7" width="5.5" height="18" rx="1.8" fill="#fff"/>
  <rect x="13.25" y="7" width="5.5" height="12.5" rx="1.8" fill="#fff" opacity="0.88"/>
  <rect x="20.5" y="7" width="5.5" height="15.5" rx="1.8" fill="#fff" opacity="0.76"/>
</svg>
`;

const MANIFEST_JSON = JSON.stringify({
  name: 'cork',
  short_name: 'cork',
  description: 'Local-first Kanban board & agent backlog mobile companion',
  start_url: './',
  scope: './',
  display: 'standalone',
  background_color: '#f6f7f9',
  theme_color: '#5e6ad2',
  icons: [
    { src: './icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
    { src: './icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    { src: './icon.svg', sizes: 'any', type: 'image/svg+xml' },
  ],
});

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

function jsonResponse(data: unknown, status = 200, cors = true): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(cors ? CORS_HEADERS : {}),
    },
  });
}

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function isAuthorized(req: Request, expectedToken: string): Promise<boolean> {
  if (!expectedToken) return false;
  const auth = req.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) return false;
  const provided = match[1].trim();
  if (!provided) return false;

  const enc = new TextEncoder();
  const [aBuf, bBuf] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(expectedToken)),
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
  ]);
  const a = new Uint8Array(aBuf);
  const b = new Uint8Array(bBuf);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method;

    if (pathname.startsWith('/api/')) {
      if (method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      if (method === 'GET' && pathname === '/api/health') {
        return jsonResponse({ ok: true, service: 'cork-relay-cf', version: 1 });
      }

      if (!(await isAuthorized(request, env.CORK_SYNC_TOKEN))) {
        return jsonResponse({ error: 'Unauthorized' }, 401);
      }

      if (method === 'GET' && pathname === '/api/state') {
        const snapRows = await env.DB.prepare(
          'SELECT project_id, project_name, synced_at, board_json FROM snapshots'
        ).all<{
          project_id: string;
          project_name: string;
          synced_at: string;
          board_json: string;
        }>();

        const opRows = await env.DB.prepare(
          'SELECT op_id, project_id, type, created_at, payload_json FROM pending_ops ORDER BY created_at ASC, op_id ASC'
        ).all<{
          op_id: string;
          project_id: string;
          type: string;
          created_at: string;
          payload_json: string;
        }>();

        const projects = (snapRows.results || []).map((r) => ({
          projectId: r.project_id,
          projectName: r.project_name,
          syncedAt: r.synced_at,
          board: JSON.parse(r.board_json),
        }));

        const pendingOps = (opRows.results || []).map((r) => ({
          opId: r.op_id,
          projectId: r.project_id,
          type: r.type,
          createdAt: r.created_at,
          payload: JSON.parse(r.payload_json),
        }));

        return jsonResponse({
          projects,
          pendingOps,
          serverTime: new Date().toISOString(),
        });
      }

      if (pathname.startsWith('/api/snapshots/')) {
        const projectId = decodeURIComponent(pathname.slice('/api/snapshots/'.length));
        if (!PROJECT_ID_RE.test(projectId) || projectId.includes('/')) {
          return jsonResponse({ error: 'Invalid projectId' }, 400);
        }

        if (method === 'PUT') {
          const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
          if (!body || typeof body !== 'object' || !body.board) {
            return jsonResponse({ error: 'Snapshot must include board' }, 400);
          }
          const projectName =
            typeof body.projectName === 'string' && body.projectName.trim()
              ? body.projectName.trim()
              : projectId;
          const syncedAt =
            typeof body.syncedAt === 'string' && body.syncedAt.trim()
              ? body.syncedAt.trim()
              : new Date().toISOString();

          await env.DB.prepare(
            `INSERT INTO snapshots (project_id, project_name, synced_at, board_json)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(project_id) DO UPDATE SET
               project_name = excluded.project_name,
               synced_at = excluded.synced_at,
               board_json = excluded.board_json`
          )
            .bind(projectId, projectName, syncedAt, JSON.stringify(body.board))
            .run();

          return jsonResponse({ ok: true, projectId });
        }

        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM snapshots WHERE project_id = ?1').bind(projectId),
            env.DB.prepare('DELETE FROM pending_ops WHERE project_id = ?1').bind(projectId),
          ]);
          return jsonResponse({ ok: true, projectId });
        }
      }

      if (method === 'POST' && pathname === '/api/ops') {
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || typeof body !== 'object') {
          return jsonResponse({ error: 'Invalid JSON body' }, 400);
        }
        const rawList = Array.isArray(body.ops) ? body.ops : [body];
        const stmts: D1PreparedStatement[] = [];
        for (const item of rawList) {
          if (!item || typeof item !== 'object') {
            return jsonResponse({ error: 'Invalid operation object' }, 400);
          }
          const op = item as Record<string, unknown>;
          const opId = typeof op.opId === 'string' ? op.opId.trim() : '';
          const projectId = typeof op.projectId === 'string' ? op.projectId.trim() : '';
          const type = typeof op.type === 'string' ? op.type : '';
          const createdAt =
            typeof op.createdAt === 'string' && op.createdAt.trim()
              ? op.createdAt.trim()
              : new Date().toISOString();
          if (!opId || !PROJECT_ID_RE.test(projectId) || !VALID_OP_TYPES.has(type) || !op.payload) {
            return jsonResponse({ error: 'Invalid operation fields' }, 400);
          }
          stmts.push(
            env.DB.prepare(
              `INSERT OR IGNORE INTO pending_ops (op_id, project_id, type, created_at, payload_json)
               VALUES (?1, ?2, ?3, ?4, ?5)`
            ).bind(opId, projectId, type, createdAt, JSON.stringify(op.payload))
          );
        }
        if (stmts.length > 0) {
          await env.DB.batch(stmts);
        }
        return jsonResponse({ ok: true, accepted: stmts.length }, 201);
      }

      if (method === 'POST' && pathname === '/api/ops/ack') {
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || !Array.isArray(body.opIds) || !body.opIds.every((id) => typeof id === 'string')) {
          return jsonResponse({ error: 'opIds must be an array of strings' }, 400);
        }
        const stmts = body.opIds.map((id) =>
          env.DB.prepare('DELETE FROM pending_ops WHERE op_id = ?1').bind(id)
        );
        if (stmts.length > 0) {
          await env.DB.batch(stmts);
        }
        return jsonResponse({ ok: true, ackedCount: stmts.length });
      }

      if (method === 'DELETE' && pathname.startsWith('/api/ops/')) {
        const opId = decodeURIComponent(pathname.slice('/api/ops/'.length));
        const res = await env.DB.prepare('DELETE FROM pending_ops WHERE op_id = ?1').bind(opId).run();
        if (!res.meta.changes) {
          return jsonResponse({ error: 'Operation not found' }, 404);
        }
        return jsonResponse({ ok: true, opId });
      }

      return jsonResponse({ error: 'API route not found' }, 404);
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      return new Response(MOBILE_HTML, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
    if (method === 'GET' && pathname === '/manifest.json') {
      return new Response(MANIFEST_JSON, {
        headers: {
          'Content-Type': 'application/manifest+json; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }
    if (method === 'GET' && pathname === '/sw.js') {
      return new Response(MOBILE_SW, {
        headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
    if (method === 'GET' && pathname === '/icon.svg') {
      return new Response(ICON_SVG, {
        headers: { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
      });
    }
    if (method === 'GET' && pathname === '/icon-192.png') {
      return new Response(decodeBase64(ICON_192_BASE64), {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
      });
    }
    if (method === 'GET' && pathname === '/icon-512.png') {
      return new Response(decodeBase64(ICON_512_BASE64), {
        headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
      });
    }

    return new Response('Not found', { status: 404 });
  },
};
