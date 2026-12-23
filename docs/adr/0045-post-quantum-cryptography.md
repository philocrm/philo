# 0045 — Post-quantum cryptography: hybrid key exchange everywhere, ML-DSA passkeys

- **Status:** Accepted (web push payloads amended by [0046](0046-push-alerts-name-no-one.md))
- **Date:** 2026-12-23
- **Amends:** [ADR-0039](0039-operator-tooling.md) (which passkey algorithms
  are accepted)

## Context

A large quantum computer would break RSA and elliptic curves. NIST's final
[IR 8547](https://nvlpubs.nist.gov/nistpubs/ir/2026/NIST.IR.8547.pdf)
(October 2026) deprecates both after 2030 and disallows them after 2035. The
two uses of them are not equally urgent:

- **Key exchange is urgent now.** Traffic recorded today can be decrypted
  later. The fix in use is the hybrid group X25519MLKEM768
  ([RFC 10024](https://www.rfc-editor.org/rfc/rfc10024)): an attacker has to
  break both X25519 and ML-KEM-768.
- **Signatures are not.** Forging one needs the quantum computer at the time,
  so a short-lived signature made today is not at risk.

AES-256, SHA-256, HMAC and argon2id stay as they are.

A review of the code on this date found:

| Where | Uses | State |
|---|---|---|
| Browser, SDK and agents to Philo | TLS at the operator's proxy | The proxy decides; the guide did not say |
| Philo to mail relays, webhooks, web push, S3, AI and ad platforms | Node's TLS defaults | Hybrid from Node 24.5, which links OpenSSL 3.5. `engines` allowed older |
| Inbound mail (ADR-0020) | Node's TLS defaults | Hybrid, when the sender offers it |
| Philo to Postgres | Node's TLS defaults, when the URL asks for TLS | Postgres 18's default `ssl_groups` leaves the hybrid out |
| Passkeys | ES256, EdDSA, RS256 | No post-quantum choice |
| id_tokens and the two-step ticket | ES256, minutes long | Classical |
| Tokens of an external IdP | Whatever its key set names | ML-DSA verifies already |
| Web push payloads (RFC 8291) and VAPID | P-256, fixed by the standard | Classical |
| Google service accounts | RS256, fixed by Google | Classical |
| Access tokens, API keys, sessions, links | Random values, stored as SHA-256 | Not affected |
| Webhook signatures, form tokens, TOTP | HMAC | Not affected |
| S3 encryption with the operator's key (SSE-C) | AES-256 | Not affected |

## Options considered

### Key exchange

1. **Rely on the runtime's defaults, and test them.** The defaults already
   prefer the hybrid and fall back for older peers, and later groups arrive
   with Node.
2. **Set the groups in Philo.** Explicit, but the list goes stale, and one
   place that forgets it differs from the rest.
3. **Require the hybrid.** Mail relays and webhook receivers without it would
   stop working.

### id_token signatures

1. **Stay on ES256 for now.** Every OIDC client library reads it.
2. **Move to ML-DSA-65** ([RFC 9964](https://www.rfc-editor.org/rfc/rfc9964.html)).
   Clients that cannot verify it would fail to sign in, to protect a token
   that has expired long before an attack is possible.

## Decision

**Key exchange: option 1.** The Node floor becomes 24.7, the first release
with both the hybrid default and ML-DSA. Tests connect Philo's clients and its
mail receiver to peers that accept only X25519MLKEM768, and the image's smoke
test checks the runtime it ships. No product code may set `ecdhCurve`, `ciphers` or
`maxVersion` on a connection without a superseding ADR. DEPLOYMENT.md says
which proxy and Postgres versions and settings complete the path, and how to
check it.

**Passkeys: offer ML-DSA first.** The order is ML-DSA-65, ML-DSA-87,
ML-DSA-44, then the three classical algorithms. An authenticator makes the
first kind it knows, so a password manager that supports ML-DSA uses it and
every other device behaves as before. ML-DSA-65 leads because it is the
usual middle strength (NIST category 3). A browser that does not know the
algorithm returns no public key, so for ML-DSA the server reads the key from
the authenticator data. WebAuthn fixes those bytes exactly, so this is a
prefix check, not a CBOR parser. Existing passkeys keep working; they cannot be
converted, only added again.

**id_tokens: option 1**, and the two-step ticket with them. Access tokens are
opaque, so nothing that grants access depends on this key (ADR-0006).

**An external IdP may sign with ML-DSA.** This already worked; a test now
holds it.

## Consequences

- With a current proxy, traffic between people, agents and Philo cannot be
  recorded now and decrypted later. Mail is protected only up to the relay
  Philo hands it to.
- **Web push stays classical inside its TLS connection.** The push service
  holds a message encrypted to a P-256 key, and a new-lead alert names the
  lead and their contact details. A post-quantum replacement is only an
  individual IETF draft so far
  ([draft-thomson-webpush-hpke](https://datatracker.ietf.org/doc/draft-thomson-webpush-hpke/)).
- ML-DSA answers are larger (up to about 6 KB at sign-in, 3.5 KB per stored
  key), within the existing limits.
- A Node build linked to a system OpenSSL older than 3.5 gets neither the
  hybrid nor ML-DSA, whatever its version. The official image and nodejs.org
  builds are not affected.
- Revisit id_tokens when common OIDC libraries verify ML-DSA, and before the
  end of 2030 in any case. Revisit web push when its standard moves.
