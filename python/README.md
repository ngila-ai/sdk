# Ngila for Python

Ask typed questions about text, images, recordings and video with the [Ngila System One API](https://ngila.ai/docs/api/system-one). The client uses the Python standard library and supports Python 3.9 or newer.

```sh
python -m pip install --upgrade ngila
```

Set `NGILA_API_KEY` in your server environment. If you previously downloaded a standalone `ngila.py`, move it out of the script directory so Python imports the installed package.

```python
from ngila import NgilaClient

client = NgilaClient()
reply = client.system_one(
    state="The front desk is open until 6 pm.",
    questions={"open": {"type": "noul", "instructions": "Is the desk open at noon?"}},
)
print(reply["answers"]["open"]["noul"])
```

## Compare video, speech and text

```python
from ngila import NgilaClient, video

reply = NgilaClient().system_one(
    state={"listing": "Screen in mint condition", "clip": "<clip>"},
    assets={"<clip>": video("phone.mp4")},
    questions={
        "visible_damage": {"type": "noul", "instructions": "Is the screen visibly cracked?"},
        "spoken_claim": {"type": "noul", "instructions": "Does the seller say the screen is cracked?"},
        "consistent": {"type": "noul", "instructions": "Does the written listing agree with both the speaker and the visible screen condition?"},
    },
)
print(reply["answers"])
```

Use `audio("call.mp3")` for a recording or `image("photo.jpg")` for a photo. Import each helper from `ngila`. Media helpers read files or download URLs locally before uploading the content. Use trusted inputs. Install FFmpeg and ffprobe for audio and video conversion, Pillow for image preparation, and pillow-heif for HEIC support.

See the [Python guide](https://ngila.ai/docs/sdk/python) for asynchronous calls with `system_one_async`, [audio](https://ngila.ai/docs/audio) and [video](https://ngila.ai/docs/video) for input limits. Run `ngila --version` or `python -m ngila --version` to check the installed version.
