import { describe, expect, it } from 'vitest';
import { fetchRepository } from '../src/plugin-fetch.js';
import { PluginError } from '../src/plugin-common.js';

/** Where a plugin may come from over Git. */

describe('fetchRepository', () => {
  it('fetches nothing over the network without encryption: a plugin runs programs', async () => {
    for (const address of ['http://example.com/plugin.git', 'git://example.com/plugin', 'HTTP://localhost.example.com/x.git']) {
      await expect(fetchRepository(address)).rejects.toThrow(new PluginError(`${address} would be fetched without encryption, and a plugin runs programs. Use its https:// or ssh address.`));
    }
  });

  it('lets plain http through for this computer: there it goes over no network', async () => {
    // Nothing listens on port 1, so Git itself fails, after the check.
    await expect(fetchRepository('http://127.0.0.1:1/plugin.git')).rejects.toThrow(/^git clone failed/);
  });
});
