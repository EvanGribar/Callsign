# frozen_string_literal: true

require "securerandom"

# Callsign runtime for Ruby: carries Callsign error codes on exceptions.
#
# `callsign generate` rewrites `raise OrderNotFound, "gone"` as
# `raise Callsign.identify(OrderNotFound.new("gone"), "APP-8F29C2A1")`. identify returns the very
# same exception, so the program behaves exactly as before. The code is kept in weak-key storage
# keyed by the exception object (ObjectSpace::WeakKeyMap on Ruby 3.3+, or ObjectSpace::WeakMap
# backed by a frozen string pool on older Rubies): the exception's class, message, backtrace,
# cause, instance variables and #inspect are unchanged, and nothing keeps it alive.
#
# No dependencies; no method here raises.
module Callsign
  VERSION = "0.8.2" # x-release-please-version

  # The one name the code goes under in logs, spans, tags and event properties.
  CODE_ATTRIBUTE = "callsign.code"

  # Content type of an RFC 9457 problem details response.
  PROBLEM_CONTENT_TYPE = "application/problem+json"

  CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
  MAX_DEPTH = 10
  TITLES = {
    400 => "Bad Request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not Found",
    405 => "Method Not Allowed", 409 => "Conflict", 410 => "Gone", 413 => "Content Too Large",
    415 => "Unsupported Media Type", 422 => "Unprocessable Content", 429 => "Too Many Requests",
    500 => "Internal Server Error", 501 => "Not Implemented", 502 => "Bad Gateway",
    503 => "Service Unavailable", 504 => "Gateway Timeout"
  }.freeze

  if defined?(ObjectSpace::WeakKeyMap)
    @codes = ObjectSpace::WeakKeyMap.new
    @code_pool = nil
  else
    @codes = ObjectSpace::WeakMap.new
    @code_pool = {}
  end
  @lock = Mutex.new

  class << self
    # Attach a Callsign code to +error+ and return the same object. Anything that is not an
    # exception, or an empty +code+, is returned unchanged; an exception that already has a code
    # keeps the first one.
    def identify(error, code)
      return error unless error.is_a?(Exception) && code.is_a?(String) && !code.empty?

      @lock.synchronize do
        unless @codes.key?(error)
          @codes[error] =
            if @code_pool
              stored = @code_pool[code]
              unless stored
                stored = code.dup.freeze
                @code_pool[stored] = stored
              end
              stored
            else
              code.dup.freeze
            end
        end
      end
      error
    rescue StandardError
      error
    end

    # The code attached directly to +error+, or nil. Never invents one.
    def get_error_code(error)
      return nil unless error.is_a?(Exception)

      code = @lock.synchronize { @codes.key?(error) ? @codes[error] : nil }
      code.is_a?(String) && !code.empty? ? code : nil
    rescue StandardError
      nil
    end

    # True when +error+ carries a code.
    def identified?(error)
      !get_error_code(error).nil?
    end

    # Like get_error_code, but also follows #cause (set automatically when you raise inside a
    # rescue). Stops after 10 links and on cycles.
    def find_error_code(error)
      seen = {}.compare_by_identity
      current = error
      (MAX_DEPTH + 1).times do
        break unless current.is_a?(Exception) && !seen.key?(current)

        seen[current] = true
        code = get_error_code(current)
        return code if code

        current = current.cause
      end
      nil
    rescue StandardError
      nil
    end

    # An id for one occurrence of an error: 10 time + 10 random Crockford base32 characters.
    def create_incident_id(now_ms = nil)
      t = [now_ms || (Time.now.to_r * 1000).floor, 0].max
      head = +""
      10.times do
        head.prepend(CROCKFORD[t % 32])
        t /= 32
      end
      head + SecureRandom.random_bytes(10).bytes.map { |b| CROCKFORD[b % 32] }.join
    end

    # An RFC 9457 problem details body for +error+, safe to send to a client: status, a generic
    # title, the code (only when the exception has one) and a new incident id. The message and
    # backtrace are never included. In Rails: `render json: body, status: body["status"],
    # content_type: Callsign::PROBLEM_CONTENT_TYPE`.
    def problem_details(error, status: 500)
      status = 500 unless status.is_a?(Integer) && status.between?(400, 599)
      body = { "type" => "about:blank", "title" => TITLES.fetch(status, "Error"), "status" => status }
      code = find_error_code(error)
      body["code"] = code if code
      body["incidentId"] = create_incident_id
      body
    end

    # {"callsign.code" => code} for a log, span or event, or {}. With Sentry:
    # `Sentry.set_tags(Callsign.attributes(e))`.
    def attributes(error)
      code = find_error_code(error)
      code ? { CODE_ATTRIBUTE => code } : {}
    end
  end
end
