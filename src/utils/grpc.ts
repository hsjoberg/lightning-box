import fs from "fs";
import { CallOptions, Client, loadPackageDefinition, credentials, Metadata } from "@grpc/grpc-js";
import os from "os";
import * as protoLoader from "@grpc/proto-loader";
import { GrpcObject } from "@grpc/grpc-js/build/src/make-client";
import config from "../../config/config";

export const rpcImpl = (rpc: string, client: Client) => {
  return (method: any, requestData: any, callback: any) => {
    client.makeUnaryRequest(
      rpc + "/" + method.name,
      (arg: any) => arg,
      (arg: any) => arg,
      requestData,
      callback,
    );
  };
};

/**
 * Keepalive pings make a connection to lnd that died silently produce an
 * error, so the streams reconnect. lnd rejects clients that ping more often
 * than `grpc.client-ping-min-wait` (default 5s) and, by default, pings sent
 * while no call is open.
 */
export const GRPC_CHANNEL_OPTIONS = {
  "grpc.keepalive_time_ms": 60_000,
  "grpc.keepalive_timeout_ms": 20_000,
  "grpc.keepalive_permit_without_calls": 0,
  // grpc-js refuses answers over 4 MB by default. ListPeers grows with the
  // node, and peers can pad it with error messages, so use lnd's own client
  // limit.
  "grpc.max_receive_message_length": 200 * 1024 * 1024,
};

/** No lnd call waits longer than this unless it sets its own deadline. */
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export const getGrpcClients = () => {
  const loaderOptions = {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  };
  const grpcServer = config.backendConfigLnd?.grpcServer;
  const tlsCert = config.backendConfigLnd?.cert.replace("~", os.homedir);
  const configuredMacaroon =
    config.backendConfigLnd?.macaroon ?? config.backendConfigLnd?.adminMacaroon;
  const macaroonPath = configuredMacaroon?.replace("~", os.homedir);
  if (!config.backendConfigLnd?.macaroon && config.backendConfigLnd?.adminMacaroon) {
    console.warn(
      "Using backendConfigLnd.adminMacaroon is deprecated; configure a least-privilege macaroon instead.",
    );
  }
  const packageDefinition = protoLoader.loadSync(
    ["./proto/lightning.proto", "./proto/router.proto"],
    loaderOptions,
  );
  const lnrpcProto = loadPackageDefinition(packageDefinition).lnrpc as GrpcObject;
  const routerProto = loadPackageDefinition(packageDefinition).routerrpc as GrpcObject;
  const macaroon = fs.readFileSync(macaroonPath ?? "").toString("hex");
  process.env.GRPC_SSL_CIPHER_SUITES = "HIGH+ECDSA";
  const lndCert = fs.readFileSync(tlsCert ?? "");
  const sslCreds = credentials.createSsl(lndCert);
  const metadata = new Metadata();
  metadata.add("macaroon", macaroon);
  const macaroonCreds = credentials.createFromMetadataGenerator((args: any, callback: any) => {
    callback(null, metadata);
  });
  const creds = credentials.combineChannelCredentials(sslCreds, macaroonCreds);

  const lightning = new (lnrpcProto as any).Lightning(
    grpcServer,
    creds,
    GRPC_CHANNEL_OPTIONS,
  ) as Client;
  const router = new (routerProto as any).Router(grpcServer, creds, GRPC_CHANNEL_OPTIONS) as Client;

  return { lightning, router };
};

export const grpcReqSerialize = (args: any) => args;

export const grpcReqDeserialize = (args: any) => args;

export const grpcMakeUnaryRequest = <Response = unknown>(
  client: Client,
  method: string,
  argument: Uint8Array,
  decoder = (data: Uint8Array) => data as any,
  options: CallOptions = {},
): Promise<Response> => {
  const callOptions: CallOptions = {
    deadline: Date.now() + DEFAULT_CALL_TIMEOUT_MS,
    ...options,
  };
  return new Promise((resolve, reject) => {
    client.makeUnaryRequest(
      method,
      grpcReqSerialize,
      grpcReqDeserialize,
      argument,
      callOptions,
      (err, res) => {
        if (err) {
          return reject(err);
        }
        resolve(decoder(res));
      },
    );
  });
};
