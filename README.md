# 📥 Lightning Box

**Lightning Box is in a very early stage, not much is finished yet.**

_Work In Progress, not suited for production just yet._
_Contributions, suggestions and ideas are appreciated._
_Database schema and configuration are bound to change._

Lightning Box is a payment inbox for [Lightning Addresses](https://lightningaddress.com).
It's mainly suited for non-custodial Lightning wallets that might not always be online to receive payments.

Lightning Box will take the payment on behalf of the wallet and then notify the user about the payment via a communication medium (Email, Telegram, Push notification...). The user is then supposed to start their wallet to withdraw.

By utilizing the widely adopted protocols `LNURL-auth` and `LNURL-withdraw`, any supporting Lightning Wallet can use Lightning Box.
Wallets that also support `LNURL-withdraw`'s [`balanceCheck`](https://github.com/fiatjaf/lnurl-rfc/blob/luds/14.md) can keep the Lightning Box as known service inside the wallet and easily withdraw from the box without leaving the wallet.

For supporting wallets of [`bLIP-TBD`](https://github.com/hsjoberg/blips/blob/lnurl-forwarding/blip-lnurlforward.md), if the wallet is online, the `LNURL-pay` request will be forwarded to the wallet app via an LN P2P message, so that it can respond back with its own invoice. In this mode Lightning Box does not take the payment on behalf of the wallet.
This mode is available in Blixt Wallet since version [0.6.9-420](https://github.com/hsjoberg/blixt-wallet/releases/tag/v0.6.9-420).

## Build

Lightning Box requires lnd as the Lightning backend right now, though the plan is to
make the service implementation independent.

The `master` branch always expects the latest version of lnd. Lnd compiled with routerrpc is required.

1. Run lnd, wallet must be unlocked for Lightning Box to operate correctly
2. `git clone https://github.com/hsjoberg/lightning-box && cd lightning-box`
3. Copy `config/config_TEMPLATE.ts` to `config/config.ts` and set up your configuration. See config/interface.ts for documentation over the configuration
4. `npm install`
5. `npm start`

Node.js 20.17 or newer is required.

### Production security

For non-custodial deployments, set `disableCustodial: true`. This prevents the withdrawal routes and custodial invoice subscription from being registered.

Do not give the service LND's `admin.macaroon`. Bake a macaroon limited to the RPCs used in non-custodial mode, then set `backendConfigLnd.macaroon` to its path:

```sh
lncli bakemacaroon \
  uri:/lnrpc.Lightning/GetInfo \
  uri:/lnrpc.Lightning/ListPeers \
  uri:/lnrpc.Lightning/ListChannels \
  uri:/lnrpc.Lightning/VerifyMessage \
  uri:/lnrpc.Lightning/SendCustomMessage \
  uri:/lnrpc.Lightning/SubscribeCustomMessages \
  --save_to /secure/path/lightning-box.macaroon
```

Keep the Fastify listener on loopback and terminate HTTPS at the reverse proxy. The server trusts forwarded client IPs only from loopback proxies so rate limiting remains per client.

Names that could pass for the service itself (`admin`, `support`, `blixt`...) can't be registered. Add your own with `reservedAliases` in the configuration.

### Custodial mode

With `disableCustodial: false`, Lightning Box takes payments for wallets that are offline and pays them out through LNURL-withdraw. It then holds other people's money, and needs more of lnd:

```sh
lncli bakemacaroon \
  uri:/lnrpc.Lightning/GetInfo \
  uri:/lnrpc.Lightning/ListPeers \
  uri:/lnrpc.Lightning/ListChannels \
  uri:/lnrpc.Lightning/VerifyMessage \
  uri:/lnrpc.Lightning/SendCustomMessage \
  uri:/lnrpc.Lightning/SubscribeCustomMessages \
  uri:/lnrpc.Lightning/AddInvoice \
  uri:/lnrpc.Lightning/SubscribeInvoices \
  uri:/lnrpc.Lightning/DecodePayReq \
  uri:/lnrpc.Lightning/SendPaymentSync \
  uri:/routerrpc.Router/TrackPaymentV2 \
  --save_to /secure/path/lightning-box.macaroon
```

- A withdrawal sets the user's payments aside before it is paid, and only lnd's final outcome for that payment frees them or marks them as paid out. While lnd can't tell (the payment is in flight, or lnd is down), the user can't withdraw again.
- Withdrawals pay no routing fee by default, so they only succeed over a route without fees, such as a direct channel to the wallet. `withdrawalMaxFeePercent` allows a fee. The withdrawer supplies the invoice and its route hints, so they can collect whatever fee is allowed, on every withdrawal.
- Withdrawal codes are created with `scripts/create-withdrawal-code.js`. Whoever has a code can withdraw the user's balance: use long random codes and serve them over HTTPS only.
- Lightning Box remembers the last settled invoice it has handled. Payments that settle while it or lnd is down are credited when the connection is back.

# Test

To do tests run `npm test` or `npm test:coverage`.

Any new code should not decerease code coverage significantly.

## License

MIT
