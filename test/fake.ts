import { Glassix } from '../src/glassix.js';
import type { HttpRequest } from '../src/http.js';
import type { Department } from '../src/tokens.js';

export const SALES = { id: '11111111-1111-4111-8111-111111111111', name: 'Sales' };
export const SUPPORT = { id: '22222222-2222-4222-8222-222222222222', name: 'Support' };
export const DANA_ID = '9f3c2a10-5b7e-4c1d-8a2f-0d6e4b9c7a11';
export const SUPPORT_TOO = { id: '33333333-3333-4333-8333-333333333333', name: 'support' };

// Stands in for the session and for the Glassix API. Each department gets its own access token, and a token can be ended.
type Answer = { status: number; body: unknown; isUnread?: boolean; file?: { bytes: Buffer; contentType: string } };

export function fake(departments: Department[], answerOf: (request: HttpRequest, department: Department) => Answer | Promise<Answer> = () => ({ status: 200, body: {} }), filesFolder?: string) {
  const state = {
    requests: [] as HttpRequest[],
    minted: 0,
    ended: new Set<string>(),
    tokens: new Map<string, string>(),
    departments,
    clock: 1_000_000,
    signIn: 'first-sign-in' as string | null,
    userId: DANA_ID,
  };
  const session = {
    signInId: async () => state.signIn,
    family: async () => 4 as const,
    departments: async () => state.departments,
    userName: async () => 'dana@acme.example',
    userId: async () => state.userId,
    accessToken: async (departmentId: string) => {
      if (!state.tokens.has(departmentId)) {
        state.tokens.set(departmentId, `token-${departmentId.slice(0, 4)}-${++state.minted}`);
      }

      return state.tokens.get(departmentId)!;
    },
    forgetAccessToken: (departmentId: string, token: string) => {
      if (state.tokens.get(departmentId) === token) {
        state.tokens.delete(departmentId);
      }
    },
  };
  const send = async (request: HttpRequest) => {
    state.requests.push(request);
    if (!request.bearer || state.ended.has(request.bearer)) {
      return { status: 401, body: { ErrorMessage: 'You are unauthorized', ErrorCode: 'AccessTokenRevoked' } };
    }

    const department = state.departments.find((each) => request.bearer!.startsWith(`token-${each.id.slice(0, 4)}-`))!;

    return answerOf(request, department);
  };

  return { state, glassix: new Glassix(send, session, () => state.clock, filesFolder) };
}
