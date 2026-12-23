export interface Config {
  // Current environment
  env: "prod" | "development" | "test";

  // serverHost is the host interface, optionally with port (i.e 127.0.0.1:8080).
  serverHost: string;

  // domain is the domain name to be used for Lighting Addresses (i.e satoshi@<domain>).
  domain: string;

  // domainUrl is the accessible URL (i.e http://site.com).
  // This is needed to be able to construct lnurl callbacks.
  domainUrl: string;

  // backend is the lightning node that will act as a backend for this server.
  backend: "lnd";

  // Backend config specifically for lnd.
  backendConfigLnd?: {
    // Address to the gRPC server (i.e 127.0.0.1:10009).
    grpcServer: string;

    // Path to tls.cert (i.e ~/.lnd/tls.cert).
    cert: string;

    // Path to a least-privilege macaroon baked for Lightning Box.
    macaroon?: string;

    // Deprecated compatibility option. Prefer `macaroon` with a restricted macaroon.
    adminMacaroon?: string;
  };

  // The number of single payment withdrawals (in contrast to batch withdrawal) we allow.
  // If exceeded, batch withdrawal is enforced.
  singlePaymentForwardWithdrawLimit: number;

  // Disable the custodial part of Lightning Box.
  // This requires users to be online at the time of the payment request.
  // Otherwise the request will immediately fail.
  disableCustodial: boolean;

  // Optional. Further aliases that can't be registered, on top of the built-in
  // list of names that could pass for the service itself (admin, support...).
  reservedAliases?: string[];

  // Optional, custodial mode only. The highest routing fee Lightning Box pays
  // for a withdrawal, in percent of the amount. Default 0: withdrawals only go
  // over routes without fees, such as a direct channel to the wallet.
  // The withdrawer supplies the invoice and its route hints, so whatever is
  // allowed here they can collect themselves on every withdrawal.
  withdrawalMaxFeePercent?: number;
}
