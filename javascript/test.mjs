import test from 'node:test';
import assert from 'node:assert/strict';
import { NgilaClient, audio, noul, AuthenticationError } from 'ngila';

test('sends media as multipart with the matching state reference', async t => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.ngila.ai/v1/systemone');
    assert.equal(init.headers.Authorization, 'Bearer test');
    assert.ok(init.body instanceof FormData);
    assert.match(await new Response(init.body).text(), /<call>/);
    return Response.json({answers: {heard: {noul: 0.92}}});
  });
  const result = await new NgilaClient({apiKey:'test'}).systemOne({
    state: {call:'<call>'}, assets: {'<call>': audio(new Uint8Array([1]), 'mp3')},
    questions: {heard: noul('Is there speech?')}
  });
  assert.equal(result.answers.heard.noul, 0.92);
});

test('maps authentication errors', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({detail:'Invalid key'}, {status:401}));
  await assert.rejects(new NgilaClient({apiKey:'test'}).models(), AuthenticationError);
});
