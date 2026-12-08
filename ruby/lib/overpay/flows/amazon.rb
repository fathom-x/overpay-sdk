# frozen_string_literal: true

module Overpay
  module Flows
    # Buying from Amazon, and following an order that ships. Included into
    # Client.
    module Amazon
      # How often, and for how long, `wait_for_delivery` reads an order that
      # ships: a parcel moves over days, not seconds.
      DELIVERY_POLL = 600.0
      DELIVERY_TIMEOUT = 14 * 86_400.0
      # The organization slug of Core credits, which redeem also answers to.
      CORE_CREDIT_SLUG = "core"

      # Buy an item Amazon sells and ship it to a US address, paid from Core
      # credits: ask for a price (the listing `listings.amazon` names), wait
      # for the quote, give the address (which accepts it), pay. Returns the
      # paid order; follow it with `wait_for_delivery`.
      #
      # `product_url:` is an amazon.com product page (`/dp/...`) or an ASIN.
      # `max_total_cents:` is the most the delivered price may be: above it
      # the quote is declined and QuoteAboveLimit raised, with nothing paid.
      # A declined quote raises QuoteDeclined; one still unpriced after
      # `quote_timeout` seconds raises NotSettled (`awaiting_quote`), and the
      # request stays open to pay later.
      def amazon_order(product_url:, shipping_address:, quantity: 1, max_total_cents: nil, client_session_id: nil,
                       poll: 5.0, quote_timeout: 600.0, auth: nil)
        listing = listings.amazon
        requested = request_quote(listing_id: listing.id, buyer_note: product_url.to_s, quantity: quantity,
                                  client_session_id: client_session_id, auth: auth)
        quoted = wait_for_quote(requested.id, poll: poll, timeout: quote_timeout, auth: auth)
        if quoted.awaiting_quote?
          raise NotSettled.new(order_id: quoted.id, payment_status: quoted.payment_status, order: quoted,
                               api_message: "no price yet after #{quote_timeout.to_i}s; the request is still open")
        end
        if max_total_cents && quoted.total_usd_cents > Money.parse(max_total_cents)
          orders.decline_quote(quoted.id, auth: auth)
          raise QuoteAboveLimit.new(quoted, max_total_cents)
        end

        checkout(quoted.id, shipping_address: shipping_address, auth: auth)
        # The seller's slug finds the credits it takes (Core credits for ours).
        pay_with_credits(listing.seller&.slug || CORE_CREDIT_SLUG, quoted.id, auth: auth)
        orders.get(quoted.id, auth: auth)
      end

      # Follow an order that ships until it is delivered (or failed or
      # cancelled), reading it every 10 minutes for up to 14 days. Yields
      # each poll's WaitEvent when given a block; returns the final one.
      def wait_for_delivery(order_id, poll: DELIVERY_POLL, timeout: DELIVERY_TIMEOUT, auth: nil, &block)
        wait(order_id, poll: poll, timeout: timeout, resolve_delivered: false, auth: auth).wait(&block)
      end
    end
  end
end
