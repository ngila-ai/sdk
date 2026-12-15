# Ngila for Node.js and TypeScript

Install with `npm install ngila` on Node.js 22.13 or newer. Set `NGILA_API_KEY` in your server environment. Keep credentials out of browser code.

```js
import { NgilaClient, noul, video } from 'ngila';

const client = new NgilaClient();
const reply = await client.systemOne({
  state: {clip: '<clip>', listing: 'Mint condition'},
  assets: {'<clip>': video('phone.mp4')},
  questions: {
    visible: noul('Is the screen cracked?'),
    spoken: noul('Does the seller mention a crack?'),
    agrees: noul('Does the listing agree with both the visible screen and the spoken description?')
  }
});
console.log(reply.answers);
```

For text alone, supply a string as `state` and omit `assets`. Use `image`, `audio` and `video` for trusted local files, URLs or bytes. The client downloads remote files locally. Install FFmpeg and ffprobe for media conversion. See the [JavaScript guide](https://ngila.ai/docs/sdk/javascript) and the included TypeScript declarations.
