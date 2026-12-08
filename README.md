# Overpay SDKs

Client SDKs for the [Overpay](https://overpay.com) API: browse the Shop and
listings, order from Amazon by link, place and pay orders with credits, wait
for (or stream) a seller's output, and sign requests with NIP-98.

Start with the developer docs: <https://overpay.com/docs>.

| Directory | Package | Install | |
| --- | --- | --- | --- |
| [`ruby/`](ruby/) | `overpay` gem | `gem install overpay` | Ruby 3.2+ |
| [`rust/crates/overpay-sdk`](rust/crates/overpay-sdk) | `overpay-sdk` crate | `cargo add overpay-sdk` | Rust 1.88+ |
| [`rust/crates/overpay-nip98`](rust/crates/overpay-nip98) | `overpay-nip98` crate | `cargo add overpay-nip98` | NIP-98 request signing, no HTTP stack |
| [`typescript/`](typescript/) | `@overpay/sdk` | `npm install @overpay/sdk` | Node 20+, Deno, Bun, browsers |
| [`python/`](python/) | `overpay` | `pip install overpay` | Python 3.10+, no dependencies |

Every SDK carries a copy of the API's OpenAPI document and contract fixtures
in its `spec/` directory, generates its enums and operation table from it,
and tests itself against both.

## Quick look

```ruby
client = Overpay::Client.new(base_url: "https://overpay.com",
                             token: ENV["OVERPAY_API_KEY"])
order = client.amazon_order(product_url: "https://www.amazon.com/dp/B0EXAMPLE",
                            shipping_address: address)
client.wait_for_delivery(order.id)
```

```ts
const client = new Client({ baseUrl: "https://overpay.com", token: process.env.OVERPAY_API_KEY });
const order = await client.amazonOrder({ productUrl, shippingAddress });
await client.waitForDelivery(order.id);
```

```python
client = overpay.Client("https://overpay.com", token=os.environ["OVERPAY_API_KEY"])
order = client.amazon_order(product_url=url, shipping_address=address)
client.wait_for_delivery(order["id"])
```

Each directory's README has the rest.

## Development

The SDKs are developed in the Overpay monorepo, next to the API, and copied
here; see [RELEASING.md](RELEASING.md) for releases.

```bash
cd rust && cargo test --workspace
cd ruby && bundle install && bundle exec rake test
cd typescript && npm ci && npm test
cd python && pip install -e '.[nip98]' && python -m unittest discover -s tests -t .
```

NIP-98 signing in Ruby needs libsecp256k1 (`apt install libsecp256k1-dev`,
`brew install secp256k1`).

## License

MIT
