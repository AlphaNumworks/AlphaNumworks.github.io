---
title: alpha-py
description: A Python module providing a mini game engine (scenes, event bus, …) with a debug mode.
status: Done
contributors: @GauthierMalfilatre
---
`alpha` is a Python module built into Alpha OS that provides a basic game engine. It gives you an `App`,
a `SceneManager`, `Scene`s, an `EventBus` with `Event`s, and a `Keyboard`.

All you need to do is write classes that inherit from `Scene`, create an `App`, add your scenes to it,
then call `run()`.

```python
import alpha
from kandinsky import fill_rect

class MainScene(alpha.Scene):
    def update(self, app):
        pass

    def render(self):
        fill_rect(0, 0, 320, 222, (255, 0, 0))

app = alpha.App()
app.scenes.push(MainScene())
app.run()
```

## The game loop

On every frame, `run()` reads the keyboard, calls `update(app)` then `render()` on the current scene,
then waits for the rest of the frame, so the game never runs faster than its tickrate: 30 frames per
second by default, changed with `app.set_tickrate(60)`. If a frame takes longer, the game slows down.
The loop ends when there is no scene left.

## Scenes

`app.scenes` is a stack of scenes:

- `push(scene)` puts a scene on top (a pause menu over the game, for example), `pop()` removes it.
- `change(scene)` replaces the whole stack with one scene.
- `current()` returns the scene on top.

A scene can override `on_start(app)` and `on_dispose(app)`, called when it enters or leaves the stack.

Scenes also have a *dirty* flag, to redraw only when something changed: `mark_dirty()`,
`mark_clean()` and `is_dirty()`.

```python
class Game(alpha.Scene):
    def render(self):
        if not self.is_dirty():
            return
        fill_rect(0, 0, 320, 222, (255, 255, 255))
        self.mark_clean()
```

## Keyboard

`app.keyboard` tells whether a key was just pressed or just released on this frame, instead of whether
it is held down:

```python
import ion

class Menu(alpha.Scene):
    def update(self, app):
        if app.keyboard.press(ion.KEY_OK):
            app.scenes.change(Game(), app)
```

## Events

`app.events` lets parts of your game talk to each other without knowing about each other.
Subscribers run in ascending priority order and receive an `Event` with its `type` and `data`:

```python
def on_score(event):
    print("+", event.data["points"])

app.events.subscribe(on_score, "score", priority=1)
app.events.dispatch("score", points=10)
```

## Debug mode

Create the app with `alpha.App(True)` to show an overlay in the top-left corner: current and target FPS,
memory used by Python, the current scene, and how long `update()` and `render()` take, with the slowest
frame of the last 60.

## On your computer

The [Alpha-Numworks](https://github.com/AlphaNumworks/Alpha-Numworks) package ports the module to
Python on your computer, so you can write and test your game there before running it on the calculator.
