# Haram Blur ++

A rework of [HaramBlur](https://github.com/alganzory/HaramBlur) by alganzory, under the same licence (AGPL-3.0).
Everything runs on the computer: no image is sent to any detection server.

## What changed

- **Images** are blurred by a style sheet applied before the first paint. They are revealed only after being checked. If a check fails, they stay blurred.
- **Videos** go through a short delay line (0.5 s by default, picture and sound together). A frame is shown clear only when the checked samples before and after it are both clean and its own shot has been checked. The delay grows, up to 1.5 s, if the machine is slow.
- **Detector**: YOLOv8s trained on Open Images V7 (women, girls, men, people, body parts), instead of face detection. The original nudity model is kept for images.
- **People only** (optional): covers the people instead of the whole picture, for images and videos. Next to a woman, anyone not clearly recognised as a man is covered too. Pictures caught by the nudity filter, and backgrounds, stay fully blurred.
- **Unblurring**: immediate when a video changes shot; within one shot, after an adjustable wait (0.3 s by default).
- **Sensitivity** slider with six levels, applied immediately.

## Install

1. Unzip the folder somewhere permanent.
2. Open `chrome://extensions` and turn on *Developer mode*.
3. Click *Load unpacked* and choose the folder. Disable the original HaramBlur.

Needs Chrome 148 or later. No build step.

## Measurements

1,100 photos from the Open Images V7 test split: 500 with a woman or girl, 300 with men only, 300 without people. Woman detector alone, 640 px. Share of photos blurred:

| Level | Woman | Men only | No people | People-only mode: every woman at least 90% covered |
|---|---|---|---|---|
| Légère | 72.2% | 4.0% | 0.0% | 59.0% |
| Modérée | 88.0% | 9.0% | 0.0% | 76.4% |
| Élevée | 93.2% | 16.7% | 0.3% | 82.8% |
| Sensible (default) | 96.2% | 23.0% | 0.7% | 88.4% |
| Très sensible | 97.8% | 29.0% | 1.0% | 90.2% |
| Toute personne | 99.0% | 89.3% | 1.7% | 88.0% |

The detector was trained on the training split of the same collection, so other kinds of images may score lower.

## Known limits

- DRM-protected video (Netflix and similar) cannot be read, so it is not usable while the extension is on for that site.
- Pictures drawn in a page's own `<canvas>` are not covered.
- Backgrounds set in style sheets are read again when an element or one of its parents changes class, when a state attribute changes (`id`, `open`, `aria-*`, `data-*`), when a script writes a rule and when a style sheet fetches a new picture. What is on screen is also read again four times per second: a picture already loaded, brought back without any of these signs (a box ticked by a script, for example), can show for about 0.1 to 0.25 s, or longer inside a web component.
- Background boxes under 32 px on both sides are treated as icons and are not checked until they grow.
- Animations (GIF, WebP) are judged on one picture every 0.15 s for the first 48 looks, then further apart. They stay blurred meanwhile: a 6 s animation took 13 s on a computer without a graphics card.
- An image from another site is judged on the detector's own copy. If its proportions differ from what the page shows, or if the server forbids reuse (`no-store`), that copy is discarded; the image is then read from the page, or stays blurred. A server that sends a different picture of the same proportions without `no-store` can be missed.
- On a machine without WebGPU, samples are further apart: someone who walks into a continuous shot and leaves again very quickly can be missed.
- `src/media-cors.json` adds a permissive CORS header to media responses so that videos hosted on another domain can be checked.

## Credits

HaramBlur (AGPL-3.0), Ultralytics YOLOv8 (AGPL-3.0), nsfwjs (MIT), Human (MIT), ONNX Runtime Web (MIT).
