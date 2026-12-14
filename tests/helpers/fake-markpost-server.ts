import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

type FakeRecord = { uuid: string; title: string; content: string };

type Waiter = { request: string; resolve: () => void };

const jsonResponse = (response: ServerResponse, body: unknown): void => {
  response.setHeader("Content-Type", "application/vnd.api+json");
  response.end(JSON.stringify(body));
};

const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks).toString("utf8");
};

// The slice of the markpost API a sync pass touches: settings, the pending
// record list, and bulk delete. Records leave `pending` only when a DELETE
// arrives, like a real account with autoDelete on, so a sync that dies before
// its settle step leaves them pending for the next run.
export type FakeMarkpostServer = {
  baseUrl: string;
  pending: () => string[];
  // Every request seen so far, as `METHOD /path`.
  requests: string[];
  // Holds the response to the next matching request until `release()`.
  holdNext: (request: string) => { release: () => void };
  waitForRequest: (request: string) => Promise<void>;
  close: () => Promise<void>;
};

export const startFakeMarkpostServer = async (
  records: FakeRecord[],
  { autoSync }: { autoSync: boolean },
): Promise<FakeMarkpostServer> => {
  const pendingRecords = new Map(
    records.map((record) => [record.uuid, record]),
  );
  const requests: string[] = [];
  const waiters: Waiter[] = [];
  const holds = new Map<string, Promise<void>>();

  const noteRequest = (request: string): void => {
    requests.push(request);
    waiters
      .filter((waiter) => waiter.request === request)
      .forEach((waiter) => waiter.resolve());
  };

  const respond = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const label = `${request.method} ${pathname}`;
    noteRequest(label);
    await holds.get(label);

    if (label === "GET /api/settings") {
      return jsonResponse(response, {
        data: {
          type: "user_settings",
          id: "settings",
          attributes: {
            autoSync,
            autoDelete: true,
            frontmatter: false,
            conflictStrategy: "suffix",
          },
        },
      });
    }

    if (label === "GET /api/records") {
      return jsonResponse(response, {
        data: [...pendingRecords.values()].map((record) => ({
          type: "records",
          id: record.uuid,
          attributes: {
            ...record,
            createdAt: "2026-12-13T09:00:00.000Z",
            status: "pending",
          },
        })),
        meta: { total: pendingRecords.size, size: 100, hasMore: false },
        links: { next: null, prev: null },
      });
    }

    if (label === "DELETE /api/records") {
      const body = JSON.parse(await readBody(request)) as {
        data: { attributes: { uuids: string[] } };
      };
      const { uuids } = body.data.attributes;
      uuids.forEach((uuid) => pendingRecords.delete(uuid));

      return jsonResponse(response, { meta: { deleted: uuids.length } });
    }

    response.statusCode = 404;
    jsonResponse(response, { data: { errors: [{ status: "404" }] } });
  };

  const server: Server = createServer((request, response) => {
    // A client killed mid-request (the tests do this on purpose) aborts the
    // body read; that is not a failure of the fake server.
    respond(request, response).catch(() => response.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    pending: () => [...pendingRecords.keys()],
    requests,
    holdNext: (request) => {
      let release: () => void = () => {};
      holds.set(
        request,
        new Promise<void>((resolve) => {
          release = () => {
            holds.delete(request);
            resolve();
          };
        }),
      );

      return { release };
    },
    waitForRequest: (request) =>
      new Promise<void>((resolve) => {
        if (requests.includes(request)) {
          return resolve();
        }

        waiters.push({ request, resolve });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};
