# Ngila SDKs

Use [Ngila System One](https://ngila.ai/docs/api/system-one) to ask typed questions about text, images, audio and video. Each client supports requests that combine video frames, synchronized sound and written context.

| Client | Install | Guide |
| --- | --- | --- |
| [Python 3.9+](python/) | `python -m pip install -U ngila` | [Python reference](https://ngila.ai/docs/sdk/python) |
| [Node.js 22.13+ and TypeScript](javascript/) | `npm install ngila` | [JavaScript reference](https://ngila.ai/docs/sdk/javascript) |

Use SDK version 0.1.0 or newer. Version 0.0.1 only prints project information. Set `NGILA_API_KEY` in the server environment. Never commit a key or bundle it with browser code.

## Python

```python
from ngila import NgilaClient

reply = NgilaClient().system_one(
    state="I paid twice for this order.",
    questions={"duplicate": {"type": "noul", "instructions": "Does the customer report a duplicate charge?"}},
)
print(reply["answers"]["duplicate"]["noul"])
```

## JavaScript and TypeScript

```js
import { NgilaClient, noul } from 'ngila';

const reply = await new NgilaClient().systemOne({
  state: 'I paid twice for this order.',
  questions: { duplicate: noul('Does the customer report a duplicate charge?') }
});
console.log(reply.answers.duplicate.noul);
```

## Development

Run `cd python && python -m unittest` or `cd javascript && npm test` from the repository root. Tests use local fixtures and require no API key. See each package directory for media examples.

## Releases

Both registries use GitHub Actions trusted publishing. Register owner `ngila-ai`, repository `sdk`, workflow `publish.yml` and the corresponding GitHub environment (`pypi` or `npm`) in each registry.

Update `__version__` in `python/ngila.py` or `version` in `javascript/package.json`, merge to main, then push a matching tag such as `python-v0.1.1` or `js-v0.1.1`. Only the selected package is published. Version checks and tests run before publication.

[MIT license](LICENSE)
