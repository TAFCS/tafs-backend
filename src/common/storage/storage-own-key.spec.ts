import { StorageService } from './storage.service';

/** TAFSD-571: ownKeyFromUrl only ever yields a key for a URL inside our own bucket. */
describe('StorageService.ownKeyFromUrl', () => {
  const make = (cdn?: string) =>
    new StorageService({
      get: (k: string) =>
        ({
          DO_SPACES_REGION: 'sgp1',
          DO_SPACES_ENDPOINT: 'https://sgp1.digitaloceanspaces.com',
          DO_SPACES_KEY: 'k',
          DO_SPACES_SECRET: 's',
          DO_SPACES_BUCKET: 'tafs',
          DO_SPACES_CDN_ENDPOINT: cdn,
        })[k],
    } as any);

  it('returns the key for the CDN endpoint and the bucket on the Spaces endpoint', () => {
    const s = make('https://assets.tafs.example');
    expect(s.ownKeyFromUrl('https://assets.tafs.example/media/students/10/a.jpg?v=2')).toBe('media/students/10/a.jpg');
    expect(s.ownKeyFromUrl('https://sgp1.digitaloceanspaces.com/tafs/media/students/10/a.jpg')).toBe('media/students/10/a.jpg');
    expect(s.ownKeyFromUrl('https://tafs.sgp1.digitaloceanspaces.com/media/a.jpg')).toBe('media/a.jpg');
    expect(s.ownKeyFromUrl('https://tafs.sgp1.cdn.digitaloceanspaces.com/media/a.jpg')).toBe('media/a.jpg');
  });

  it('returns null for anything else', () => {
    const s = make('https://assets.tafs.example');
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5:8080/internal.png',
      'https://assets.tafs.example.evil.com/a.jpg',
      'https://assets.tafs.example@evil.com/a.jpg',
      'https://sgp1.digitaloceanspaces.com/other-bucket/a.jpg',
      'https://assets.tafs.example/media/../secrets/a.jpg',
      'media/a.jpg',
      '',
      null,
    ]) {
      expect(s.ownKeyFromUrl(url)).toBeNull();
    }
  });

  it('returns null when storage is not configured', () => {
    const s = new StorageService({ get: () => undefined } as any);
    expect(s.ownKeyFromUrl('http://mock-storage/a.jpg')).toBeNull();
  });
});
