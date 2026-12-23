import { lnrpc } from "../src/proto";

jest.mock("../src/utils/grpc", () => ({ grpcMakeUnaryRequest: jest.fn() }));

const grpcMock = jest.requireMock("../src/utils/grpc") as { grpcMakeUnaryRequest: jest.Mock };
const lndApi = jest.requireActual("../src/utils/lnd-api") as typeof import("../src/utils/lnd-api");

const pubkey = "02".repeat(33);

beforeEach(() => {
  grpcMock.grpcMakeUnaryRequest.mockReset();
  grpcMock.grpcMakeUnaryRequest.mockImplementation(async () =>
    lnrpc.ListPeersResponse.create({ peers: [{ pubKey: pubkey }] }),
  );
});

test("asks lnd for each peer's latest error only", async () => {
  await lndApi.listPeers({} as any);

  const [, method, request] = grpcMock.grpcMakeUnaryRequest.mock.calls[0];
  expect(method).toBe("/lnrpc.Lightning/ListPeers");
  expect(lnrpc.ListPeersRequest.decode(request).latestError).toBe(true);
});

test("peer checks within a second share one ListPeers call", async () => {
  const lightning = {} as any;

  const answers = await Promise.all([
    lndApi.checkPeerConnected(lightning, pubkey),
    lndApi.checkPeerConnected(lightning, pubkey),
    lndApi.checkPeerConnected(lightning, "03".repeat(33)),
  ]);

  expect(answers).toEqual([true, true, false]);
  expect(grpcMock.grpcMakeUnaryRequest).toHaveBeenCalledTimes(1);
});

test("a failed ListPeers call is not kept", async () => {
  const lightning = {} as any;
  grpcMock.grpcMakeUnaryRequest.mockImplementationOnce(async () => {
    throw new Error("14 UNAVAILABLE");
  });

  await expect(lndApi.checkPeerConnected(lightning, pubkey)).rejects.toThrow("UNAVAILABLE");
  expect(await lndApi.checkPeerConnected(lightning, pubkey)).toBe(true);
  expect(grpcMock.grpcMakeUnaryRequest).toHaveBeenCalledTimes(2);
});
