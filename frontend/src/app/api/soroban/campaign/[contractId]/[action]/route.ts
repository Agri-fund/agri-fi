import { withBackendProxy } from '@/lib/api-proxy';

export const POST = withBackendProxy(
  async (
    request,
    { params }: { params: { contractId: string; action: string } },
  ) => {
    const action = params.action;
    if (!['approve', 'pause', 'unpause', 'fail', 'milestone', 'distribute'].includes(action)) {
      return {
        path: `/soroban/campaign/${params.contractId}/${action}`,
        status: 404,
      };
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = {};
    }
    return {
      path: `/soroban/campaign/${params.contractId}/${action}`,
      method: 'POST',
      body,
    };
  },
);
