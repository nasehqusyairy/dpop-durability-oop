import { generateP256KeyPair, jwkThumbprint, issueAccessToken, createDpopProof, sha256b64 } from '../dpop.mjs';

/** Semantic facade for the DPoP protocol primitives used by each trial. */
export class DPoPInstrument {
  static generateKeyPair() { return generateP256KeyPair(); }
  static thumbprint(jwk) { return jwkThumbprint(jwk); }
  static issueAccessToken(options) { return issueAccessToken(options); }
  static createProof(options) { return createDpopProof(options); }
  static hash(value) { return sha256b64(value); }
}
