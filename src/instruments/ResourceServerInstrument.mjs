import { createResourceServer } from '../server.mjs';

/** Creates the local resource server under test for a trial. */
export class ResourceServerInstrument {
  static create(options) { return createResourceServer(options); }
}
