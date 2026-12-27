import { describe, expect, it } from 'vitest';
import { FRAGMENT_VERSION, readImportFragment } from './import-handshake';

describe('readImportFragment', () => {
  const POST = 'https://www.instagram.com/p/DcOX3hWFiey/';
  const cdn = 'https://scontent-vie1-1.cdninstagram.com/v/t51/x.jpg?oe=6AAA5674';
  const image = (url: string) => ({
    url: POST,
    node: { code: 'DcOX3hWFiey', media_type: 1, image_versions2: { candidates: [{ url }] } },
  });
  const onCdn = image(cdn);
  const noMedia = { url: POST, node: { code: 'DcOX3hWFiey', media_type: 1 } };
  const frag = (payload: unknown) =>
    `#v=${FRAGMENT_VERSION}&p=${encodeURIComponent(JSON.stringify(payload))}`;

  function windowWith(hash: string): { win: Window; replacedTo: () => string | undefined } {
    const replaced: string[] = [];
    const win = {
      location: { hash, pathname: '/import', search: '' },
      history: {
        replaceState: (_state: unknown, _title: string, url: string) => replaced.push(url),
      },
    } as unknown as Window;
    return { win, replacedTo: () => replaced.at(-1) };
  }

  it('reads an on-CDN post and clears the fragment from history', () => {
    const { win, replacedTo } = windowWith(frag(onCdn));
    expect(readImportFragment(win)).toEqual({ ok: true, request: onCdn });
    expect(replacedTo()).toBe('/import');
    expect(
      readImportFragment(windowWith(frag(image('https://instagram.xx.fbcdn.net/v/a.mp4'))).win),
    ).toEqual({ ok: true, request: image('https://instagram.xx.fbcdn.net/v/a.mp4') });
  });

  it('admits a post with no media URLs; the server decides it is empty, not an abuse vector', () => {
    expect(readImportFragment(windowWith(frag(noMedia)).win)).toEqual({
      ok: true,
      request: noMedia,
    });
  });

  it('refuses (ok:false) a post whose media is not on Instagram’s CDN, so nothing is POSTed', () => {
    for (const bad of [
      'https://evil.example/x.jpg',
      'http://scontent.cdninstagram.com/x.jpg',
      'https://scontent.cdninstagram.com:8443/x.jpg',
      'https://user:pw@scontent.cdninstagram.com/x.jpg',
      'https://cdninstagram.com.evil.example/x.jpg',
      'not-a-url',
    ]) {
      expect(readImportFragment(windowWith(frag(image(bad))).win), bad).toEqual({
        ok: false,
        reason: 'off-cdn',
      });
    }
  });

  it('checks video and nested carousel URLs, not only the first image', () => {
    const mixed = {
      url: POST,
      node: {
        code: 'DcOX3hWFiey',
        media_type: 8,
        carousel_media: [
          { media_type: 1, image_versions2: { candidates: [{ url: cdn }] } },
          { media_type: 2, video_versions: [{ url: 'https://evil.example/v.mp4' }] },
        ],
      },
    };
    expect(readImportFragment(windowWith(frag(mixed)).win)).toEqual({
      ok: false,
      reason: 'off-cdn',
    });
  });

  it('refuses an oversized fragment before decoding it, and still clears it', () => {
    const { win, replacedTo } = windowWith(`#v=${FRAGMENT_VERSION}&p=${'A'.repeat(70_000)}`);
    expect(readImportFragment(win)).toEqual({ ok: false, reason: 'too-large' });
    expect(replacedTo()).toBe('/import');
  });

  it('ignores a fragment that is not this transport version', () => {
    const oldVersion = windowWith(`#v=1&p=${encodeURIComponent('{}')}`);
    expect(readImportFragment(oldVersion.win)).toBeUndefined();
    expect(oldVersion.replacedTo()).toBe('/import');

    const payloadOnly = windowWith('#p=%7B%7D');
    expect(readImportFragment(payloadOnly.win)).toBeUndefined();
    expect(payloadOnly.replacedTo()).toBe('/import');

    const unrelated = windowWith('#something-else');
    expect(readImportFragment(unrelated.win)).toBeUndefined();
    expect(unrelated.replacedTo()).toBeUndefined();

    const empty = windowWith('');
    expect(readImportFragment(empty.win)).toBeUndefined();
    expect(empty.replacedTo()).toBeUndefined();
  });

  it('refuses a malformed payload but still clears it from history', () => {
    const { win, replacedTo } = windowWith(`#v=${FRAGMENT_VERSION}&p=%7Bnot-json`);
    expect(readImportFragment(win)).toBeUndefined();
    expect(replacedTo()).toBe('/import');
  });

  it('refuses a payload that is not shaped like a post', () => {
    for (const bad of [
      { url: 42, node: {} },
      { url: POST },
      { url: POST, node: [] },
      { url: 'https://evil.example/p/DcOX3hWFiey/', node: {} },
      {},
    ]) {
      expect(readImportFragment(windowWith(frag(bad)).win), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('refuses deeply nested carousel structures without overflowing the stack', () => {
    let nested: Record<string, unknown> = {
      media_type: 1,
      image_versions2: { candidates: [{ url: cdn }] },
    };
    for (let i = 0; i < 20; i += 1) {
      nested = { code: 'DcOX3hWFiey', media_type: 8, carousel_media: [nested] };
    }
    expect(readImportFragment(windowWith(frag({ url: POST, node: nested })).win)).toEqual({
      ok: false,
      reason: 'off-cdn',
    });
  });
});
