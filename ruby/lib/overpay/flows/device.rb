# frozen_string_literal: true

module Overpay
  module Flows
    # Signing in from another device (OAuth 2.0 Device Authorization Grant,
    # RFC 8628, with PKCE), for a client that can't receive a browser
    # redirect (over SSH, in a container, run by an agent). `start` asks for
    # a code; show the person `verification_uri` and `user_code` (any device
    # will do), then `wait` polls until they approve. After approving, the
    # page also shows a code to paste back: `finish_with_pasted_code` trades
    # it at once. Either way gives one token.
    class DeviceFlow
      attr_reader :client_id, :pkce, :authorization, :interval

      def self.start(client, client_name:, scope: "wallet", pkce: Pkce.generate)
        authorization = client.oauth.start_device_authorization(code_challenge: pkce.challenge, client_id: client_name,
                                                                client_name: client_name, scope: scope)
        new(client, client_id: client_name, pkce: pkce, authorization: authorization)
      end

      def initialize(client, client_id:, pkce:, authorization:)
        @client = client
        @client_id = client_id
        @pkce = pkce
        @authorization = authorization
        @interval = [authorization.interval.to_i, 1].max
        @expires_in = authorization.expires_in.to_i
      end

      def verification_uri = authorization.verification_uri
      def verification_uri_complete = authorization.verification_uri_complete
      def user_code = authorization.user_code

      # Ask once. Returns the token, or :pending / :slow_down (the interval
      # is then 5 seconds longer). Raises DeviceSignInFailed when the person
      # said no or the code ran out.
      def poll
        @client.oauth.exchange_device_code(device_code: authorization.device_code, code_verifier: pkce.verifier,
                                           client_id: client_id)
      rescue ApiError => e
        raise unless e.status == 400

        case e.api_message
        when "authorization_pending" then :pending
        when "slow_down"
          @interval += 5
          :slow_down
        when "access_denied" then raise DeviceSignInFailed, :denied
        when "expired_token" then raise DeviceSignInFailed, :expired
        else raise
        end
      end

      # Poll every `interval` seconds until the person decides or the code
      # runs out.
      def wait
        waited = 0
        loop do
          raise DeviceSignInFailed, :expired if waited >= @expires_in

          @client.sleeper.call(interval)
          waited += interval
          result = poll
          return result if result.is_a?(Models::OAuthToken)
        end
      end

      # Trade the code the approval page shows for pasting.
      def finish_with_pasted_code(code)
        @client.oauth.exchange_code(code: code.to_s.strip, redirect_uri: Resources::OAuth::OOB_REDIRECT_URI,
                                    code_verifier: pkce.verifier, client_id: client_id)
      end
    end
  end
end
