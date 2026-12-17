/** Point on the picture, 0..1 across and down. */
export type Spot = { x: number; y: number };
/** Sends an input command for the client. `quiet` ones don't report errors (refreshes and let-gos). */
export type SendInput = (command: Record<string, unknown>, quiet?: boolean) => void;

/** A finger that moves further than this (in px) is a drag, not a tap. */
const DRAG_PX = 10;
/** Camera moves go out at most this often while dragging. */
const CAMERA_MOVE_MS = 50;
/** How far the stick must lean (of its radius) to hold a direction key. */
const STICK_DEADZONE = 0.35;
const MOVE_KEYS = ["KeyW", "KeyA", "KeyS", "KeyD"] as const;

/** The movement keys a stick leaning by (dx, dy) holds, each -1..1 from the centre. */
export function stickKeys(dx: number, dy: number): Set<string> {
  const held = new Set<string>();
  if (dy < -STICK_DEADZONE) held.add("KeyW");
  if (dy > STICK_DEADZONE) held.add("KeyS");
  if (dx < -STICK_DEADZONE) held.add("KeyA");
  if (dx > STICK_DEADZONE) held.add("KeyD");
  return held;
}

/** A point clamped into the unit circle. */
export function clampToCircle(dx: number, dy: number): Spot {
  const length = Math.hypot(dx, dy);
  return length > 1 ? { x: dx / length, y: dy / length } : { x: dx, y: dy };
}

/**
 * Playing a client by touch, as on a phone: a tap on the picture is a touch on the PC (which Windows
 * turns into a click), a drag turns the camera (the right mouse button held, as on a PC), a
 * thumbstick holds W/A/S/D and a jump button holds Space, since Roblox on a PC shows neither.
 */
export class TouchControls {
  /** Fingers on the picture not yet a tap or a drag: where they landed, on the picture and on screen. */
  private landed = new Map<number, { spot: Spot; screenX: number; screenY: number }>();
  private cameraFinger: number | null = null;
  private cameraSpot: Spot = { x: 0, y: 0 };
  private cameraSentAt = 0;
  private held = new Set<string>();
  private stickFinger: number | null = null;
  private jumpFinger: number | null = null;

  constructor(private send: SendInput) {}

  key(code: string, down: boolean) {
    if (down === this.held.has(code)) return;
    if (down) this.held.add(code);
    else this.held.delete(code);
    this.send({ op: "inputKey", code, down });
  }

  fingerDown(pointer: number, spot: Spot, screenX: number, screenY: number) {
    this.landed.set(pointer, { spot, screenX, screenY });
  }

  fingerMove(pointer: number, spot: Spot, screenX: number, screenY: number, now = Date.now()) {
    const landing = this.landed.get(pointer);
    if (landing && this.cameraFinger === null && Math.hypot(screenX - landing.screenX, screenY - landing.screenY) > DRAG_PX) {
      // Now a drag: it turns the camera (one finger at a time).
      this.landed.delete(pointer);
      this.cameraFinger = pointer;
      this.cameraSentAt = now;
      this.cameraSpot = spot;
      this.send({ op: "inputCamera", what: "down", ...landing.spot });
      this.send({ op: "inputCamera", what: "move", ...spot });
      return;
    }
    if (this.cameraFinger !== pointer || now - this.cameraSentAt < CAMERA_MOVE_MS) return;
    this.cameraSentAt = now;
    this.cameraSpot = spot;
    this.send({ op: "inputCamera", what: "move", ...spot });
  }

  /** A finger leaves the picture: the end of its drag, or a tap where it landed unless cancelled. */
  fingerUp(pointer: number, spot: Spot, cancelled: boolean) {
    if (this.cameraFinger === pointer) {
      this.cameraFinger = null;
      this.cameraSpot = spot;
      this.send({ op: "inputCamera", what: "move", ...spot });
      this.send({ op: "inputCamera", what: "up", ...spot });
      return;
    }
    const landing = this.landed.get(pointer);
    this.landed.delete(pointer);
    if (!landing || cancelled) return;
    this.send({ op: "inputTouch", touch: 0, what: "down", ...landing.spot });
    this.send({ op: "inputTouch", touch: 0, what: "up", ...landing.spot });
  }

  /** Takes the stick for this finger, unless another has it. */
  grabStick(pointer: number): boolean {
    if (this.stickFinger !== null) return false;
    this.stickFinger = pointer;
    return true;
  }

  /** The stick leaned by (dx, dy) from its centre (in radii) by its finger; returns where its knob goes. */
  leanStick(pointer: number, dx: number, dy: number): Spot | null {
    if (this.stickFinger !== pointer) return null;
    const lean = clampToCircle(dx, dy);
    const want = stickKeys(lean.x, lean.y);
    MOVE_KEYS.forEach((code) => this.key(code, want.has(code)));
    return lean;
  }

  /** The stick's finger lifted; returns whether it was the stick's. */
  releaseStick(pointer: number): boolean {
    if (this.stickFinger !== pointer) return false;
    this.stickFinger = null;
    MOVE_KEYS.forEach((code) => this.key(code, false));
    return true;
  }

  pressJump(pointer: number): boolean {
    if (this.jumpFinger !== null) return false;
    this.jumpFinger = pointer;
    this.key("Space", true);
    return true;
  }

  releaseJump(pointer: number) {
    if (this.jumpFinger !== pointer) return;
    this.jumpFinger = null;
    this.key("Space", false);
  }

  /** Repeats what's held, so the PC knows it still is (it lets go of input that goes quiet). */
  refresh() {
    this.held.forEach((code) => this.send({ op: "inputKey", code, down: true, repeat: true }, true));
    if (this.cameraFinger !== null) this.send({ op: "inputCamera", what: "move", ...this.cameraSpot }, true);
  }

  /** Lets go of everything: the camera drag and any key down. */
  letGo() {
    if (this.cameraFinger !== null) this.send({ op: "inputCamera", what: "up", ...this.cameraSpot }, true);
    this.held.forEach((code) => this.send({ op: "inputKey", code, down: false }, true));
    this.held.clear();
    this.landed.clear();
    this.cameraFinger = this.stickFinger = this.jumpFinger = null;
  }
}
