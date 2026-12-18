// The one way this server talks to Glassix: https to the workspace's host, and nowhere else.
import { request } from 'node:https';
import { UserError } from './config.js';

export type Family = 4 | 6;

export type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface HttpRequest {
  method: Method;
  // Starts with "/". This server builds it from checked values. It is never an address taken from an answer.
  path: string;
  body?: unknown;
  // A body that is not JSON, such as a file's upload, with its own content type. It is sent as it is, in place of body.
  raw?: { contentType: string; bytes: Buffer };
  bearer?: string;
  // The kind of network address to connect over. Left out, the system picks.
  family?: Family;
  timeoutMs?: number;
  maxAnswerBytes?: number;
  // A file, such as a PDF: a successful answer comes back as its bytes and its kind, and is not read as JSON.
  isFile?: boolean;
}

// Sends one request and returns the status with the parsed JSON answer (null when it is not JSON).
// isUnread: the answer held something that is not JSON, such as the page of a proxy or of a network's sign-in.
// file: for a request of a file, the bytes of a successful answer and the kind of content its server named.
export type Send = (request: HttpRequest) => Promise<{ status: number; body: unknown; isUnread?: boolean; file?: { bytes: Buffer; contentType: string } }>;

export const UNEXPECTED_ANSWER = 'Glassix sent an answer the connector does not understand. Try again, or update the connector.';

// The whole request, from connecting to the last byte of the answer.
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 64 * 1024;

// Sends over https to one host only. It never follows a redirect, so a token cannot be sent anywhere but the host it came from.
export function httpsSend(host: string): Send {
  return ({ method, path, body, raw, bearer, family, timeoutMs = REQUEST_TIMEOUT_MS, maxAnswerBytes = MAX_ANSWER_BYTES, isFile = false }) =>
    new Promise((resolve, reject) => {
      const text = raw ? raw.bytes : body === undefined ? null : JSON.stringify(body);
      const headers = {
        Accept: isFile ? '*/*' : 'application/json',
        'User-Agent': 'glassix-mcp',
        // A request that changes something says how long its body is, also when it has none.
        ...(text === null ? (method === 'GET' ? {} : { 'Content-Length': 0 }) : { 'Content-Type': raw ? raw.contentType : 'application/json', 'Content-Length': Buffer.byteLength(text) }),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      };
      // The certificate is always checked, whatever the environment says.
      const call = request({ host, path, method, family, agent: false, rejectUnauthorized: true, headers }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxAnswerBytes) {
            // The request was carried out before its answer turned out too large, so for a change the outcome is not known.
            reject(new UserError('Glassix sent an answer that is too large for the connector. Ask for less at once.', 'unexpected'));
            call.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          // A file is kept as it came. A refusal of it is JSON, as every other answer.
          if (isFile && status >= 200 && status < 300) {
            resolve({ status, body: null, file: { bytes: Buffer.concat(chunks), contentType: String(response.headers['content-type'] ?? '').toLowerCase() } });
            return;
          }

          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = null;
          let isUnread = false;
          try {
            parsed = JSON.parse(text);
          } catch {
            // No content is an answer of its own. Anything else that is not JSON did not come from the API.
            isUnread = text.trim().length > 0;
          }

          resolve({ status, body: parsed, ...(isUnread ? { isUnread } : {}) });
        });
      });

      const deadline = setTimeout(() => call.destroy(Object.assign(new Error('Timed out.'), { code: 'ETIMEDOUT' })), timeoutMs);
      // A connection that closes before the answer is complete ends the call too. After a complete answer this changes nothing.
      call.on('close', () => {
        clearTimeout(deadline);
        reject(unreachable(host, 'ECONNRESET'));
      });
      // The message names only the host and the error code: never the request, which carries a token.
      call.on('error', (error: NodeJS.ErrnoException) => reject(unreachable(host, error.code)));
      call.end(text ?? undefined);
    });
}

export function unreachable(host: string, code?: string): UserError {
  return new UserError(`Could not reach ${host}${code ? ` (${code})` : ''}. Check the internet connection and the workspace name.`, 'unreachable');
}
