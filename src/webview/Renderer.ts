import vertSource from './shaders/node.vert';
import fragSource from './shaders/node.frag';
import glowVertSource from './shaders/glow.vert';
import glowFragSource from './shaders/glow.frag';
import compositeVertSource from './shaders/glowComposite.vert';
import compositeFragSource from './shaders/glowComposite.frag';
import { GLOW_STRIDE_BYTES, STRIDE_BYTES, type GlowBuffer, type InstanceBuffer } from './Culler.js';

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)!;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`shader compile failed: ${log}`);
  }
  return shader;
}

/**
 * Draws every visible node in a single instanced call.
 *
 * Circles are evaluated as a signed distance field in the fragment shader rather than
 * sampled from a texture, so the edge stays exact at any magnification. That matters
 * more here than in most renderers: the entire interaction model is zooming in until a
 * node fills the screen.
 */
export class Renderer {
  private gl: WebGL2RenderingContext;
  private program!: WebGLProgram;
  private vao!: WebGLVertexArrayObject;
  private quadBuffer!: WebGLBuffer;
  private instanceBuffer!: WebGLBuffer;
  private instanceCapacity = 0;
  private uTranslate!: WebGLUniformLocation;
  private uScale!: WebGLUniformLocation;
  private uViewport!: WebGLUniformLocation;

  private glowProgram!: WebGLProgram;
  private glowVao!: WebGLVertexArrayObject;
  private glowBuffer!: WebGLBuffer;
  private glowCapacity = 0;
  private uGlowTranslate!: WebGLUniformLocation;
  private uGlowScale!: WebGLUniformLocation;
  private uGlowViewport!: WebGLUniformLocation;

  private compositeProgram!: WebGLProgram;
  private compositeVao!: WebGLVertexArrayObject;
  private uCompositeGain!: WebGLUniformLocation;
  private glowTexture: WebGLTexture | null = null;
  private glowFramebuffer: WebGLFramebuffer | null = null;
  private glowFieldWidth = 0;
  private glowFieldHeight = 0;

  constructor(private canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false, // the SDF does its own, and MSAA would cost fill rate for nothing
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 is unavailable in this webview. Check that hardware acceleration is enabled.');
    }
    this.gl = gl;
    this.createResources();
  }

  /**
   * Builds every GPU-side object. Called again from scratch after a context loss,
   * which webviews do hit — they get moved between editor groups and the OS reclaims
   * GPU memory behind them.
   */
  createResources(): void {
    const gl = this.gl;

    const vert = compile(gl, gl.VERTEX_SHADER, vertSource);
    const frag = compile(gl, gl.FRAGMENT_SHADER, fragSource);
    const program = gl.createProgram()!;
    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`program link failed: ${gl.getProgramInfoLog(program)}`);
    }
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    this.program = program;

    this.uTranslate = gl.getUniformLocation(program, 'u_translate')!;
    this.uScale = gl.getUniformLocation(program, 'u_scale')!;
    this.uViewport = gl.getUniformLocation(program, 'u_viewport')!;

    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);

    this.quadBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.instanceBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    this.instanceCapacity = 0;

    // centre (vec2), radius, fill (vec4 u8), params (shape, pattern, brightness, rim),
    // pattern scale
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, STRIDE_BYTES, 0);
    gl.vertexAttribDivisor(1, 1);

    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, STRIDE_BYTES, 8);
    gl.vertexAttribDivisor(2, 1);

    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, STRIDE_BYTES, 12);
    gl.vertexAttribDivisor(3, 1);

    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, STRIDE_BYTES, 16);
    gl.vertexAttribDivisor(4, 1);

    gl.enableVertexAttribArray(5);
    gl.vertexAttribPointer(5, 1, gl.FLOAT, false, STRIDE_BYTES, 32);
    gl.vertexAttribDivisor(5, 1);

    gl.bindVertexArray(null);

    this.createGlowResources();

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  private link(vertexSource: string, fragmentSource: string): WebGLProgram {
    const gl = this.gl;
    const vert = compile(gl, gl.VERTEX_SHADER, vertexSource);
    const frag = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram()!;
    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`program link failed: ${gl.getProgramInfoLog(program)}`);
    }
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    return program;
  }

  private createGlowResources(): void {
    const gl = this.gl;
    const program = this.link(glowVertSource, glowFragSource);
    this.glowProgram = program;
    this.uGlowTranslate = gl.getUniformLocation(program, 'u_translate')!;
    this.uGlowScale = gl.getUniformLocation(program, 'u_scale')!;
    this.uGlowViewport = gl.getUniformLocation(program, 'u_viewport')!;

    this.glowVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.glowVao);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.glowBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.glowBuffer);
    this.glowCapacity = 0;
    this.glowTexture = null;
    this.glowFramebuffer = null;
    this.glowFieldWidth = 0;
    this.glowFieldHeight = 0;

    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, GLOW_STRIDE_BYTES, 0);
    gl.vertexAttribDivisor(1, 1);

    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, GLOW_STRIDE_BYTES, 8);
    gl.vertexAttribDivisor(2, 1);

    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, GLOW_STRIDE_BYTES, 12);
    gl.vertexAttribDivisor(3, 1);

    gl.enableVertexAttribArray(4);
    gl.vertexAttribPointer(4, 1, gl.FLOAT, false, GLOW_STRIDE_BYTES, 16);
    gl.vertexAttribDivisor(4, 1);

    gl.bindVertexArray(null);

    this.compositeProgram = this.link(compositeVertSource, compositeFragSource);
    this.uCompositeGain = gl.getUniformLocation(this.compositeProgram, 'u_gain')!;
    gl.useProgram(this.compositeProgram);
    gl.uniform1i(gl.getUniformLocation(this.compositeProgram, 'u_glow'), 0);
    // The fullscreen triangle is generated from gl_VertexID, but WebGL2 still requires
    // some vertex array to be bound.
    this.compositeVao = gl.createVertexArray()!;
  }

  /**
   * Keeps the offscreen glow field sized to the canvas.
   *
   * Deliberately half resolution: the bilinear upsample during compositing blurs the
   * field for free, which is exactly what a glow wants, and it quarters the fill cost of
   * the widest halos.
   */
  private ensureGlowField(): boolean {
    const gl = this.gl;
    const width = Math.max(1, this.canvas.width >> 1);
    const height = Math.max(1, this.canvas.height >> 1);
    if (this.glowFramebuffer && width === this.glowFieldWidth && height === this.glowFieldHeight) {
      return true;
    }

    if (this.glowTexture) gl.deleteTexture(this.glowTexture);
    if (this.glowFramebuffer) gl.deleteFramebuffer(this.glowFramebuffer);

    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    if (!complete) {
      gl.deleteTexture(texture);
      gl.deleteFramebuffer(framebuffer);
      this.glowTexture = null;
      this.glowFramebuffer = null;
      return false;
    }

    this.glowTexture = texture;
    this.glowFramebuffer = framebuffer;
    this.glowFieldWidth = width;
    this.glowFieldHeight = height;
    return true;
  }

  /**
   * Draws the open-file halos.
   *
   * Two passes, and the reason is the whole point of the feature. Drawing the halos
   * straight onto the map with additive blending makes their brightness depend on how
   * many happen to overlap: one file is faint, and a cluster of files in the same folder
   * sums past white and blows out. Turning the per-file brightness down to keep the
   * cluster under control just makes the single file invisible — the two cannot both be
   * right while the compositing sums.
   *
   * So the halos are first accumulated into an offscreen field combined with **max**
   * rather than sum. Overlapping halos take the brighter of the two, so one file and ten
   * files in the same place produce the same peak brightness. That field is then applied
   * to the scene once, as light. The result is consistent: a file looks the same wherever
   * it is and whatever is near it.
   */
  drawGlow(
    glow: GlowBuffer,
    highlight: GlowBuffer,
    translateX: number,
    translateY: number,
    scale: number,
  ): void {
    const gl = this.gl;

    if (glow.count > 0 && this.ensureGlowField()) {
      // Pass one: accumulate the field.
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.glowFramebuffer);
      gl.viewport(0, 0, this.glowFieldWidth, this.glowFieldHeight);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      this.useGlowProgram(
        glow,
        translateX * 0.5,
        translateY * 0.5,
        scale * 0.5,
        this.glowFieldWidth,
        this.glowFieldHeight,
      );
      gl.blendEquation(gl.MAX);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, glow.count);
      gl.blendEquation(gl.FUNC_ADD);

      // Pass two: apply the field to the map as light.
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.useProgram(this.compositeProgram);
      gl.bindVertexArray(this.compositeVao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.glowTexture);
      gl.uniform1f(this.uCompositeGain, 1.0);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // Pass three: the file being edited, painted over everything rather than merged into
    // the field. Added as light, its white core would only brighten what is underneath;
    // painted over, it reaches full white whatever it sits on. Full resolution, since it is
    // a single halo and the one the eye goes to.
    if (highlight.count > 0) {
      this.useGlowProgram(highlight, translateX, translateY, scale, this.canvas.width, this.canvas.height);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, highlight.count);
    }

    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(null);
  }

  /** Binds the halo program and uploads a set of halos for drawing. */
  private useGlowProgram(
    halos: GlowBuffer,
    translateX: number,
    translateY: number,
    scale: number,
    width: number,
    height: number,
  ): void {
    const gl = this.gl;
    gl.useProgram(this.glowProgram);
    gl.bindVertexArray(this.glowVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.glowBuffer);

    const needed = halos.count * GLOW_STRIDE_BYTES;
    if (needed > this.glowCapacity) {
      this.glowCapacity = Math.max(needed, this.glowCapacity * 2, 1 << 12);
      gl.bufferData(gl.ARRAY_BUFFER, this.glowCapacity, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array(halos.buffer, 0, needed));

    gl.uniform2f(this.uGlowTranslate, translateX, translateY);
    gl.uniform1f(this.uGlowScale, scale);
    gl.uniform2f(this.uGlowViewport, width, height);
  }

  get isContextLost(): boolean {
    return this.gl.isContextLost();
  }

  draw(
    instances: InstanceBuffer,
    translateX: number,
    translateY: number,
    scale: number,
    background: [number, number, number, number],
  ): void {
    const gl = this.gl;
    const w = this.canvas.width;
    const h = this.canvas.height;

    gl.viewport(0, 0, w, h);
    gl.clearColor(background[0], background[1], background[2], background[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (instances.count === 0) return;

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);

    // Reallocating only on growth keeps steady-state frames free of buffer churn.
    const needed = instances.count * STRIDE_BYTES;
    if (needed > this.instanceCapacity) {
      this.instanceCapacity = Math.max(needed, this.instanceCapacity * 2, 1 << 16);
      gl.bufferData(gl.ARRAY_BUFFER, this.instanceCapacity, gl.DYNAMIC_DRAW);
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Uint8Array(instances.buffer, 0, needed));

    gl.uniform2f(this.uTranslate, translateX, translateY);
    gl.uniform1f(this.uScale, scale);
    gl.uniform2f(this.uViewport, w, h);

    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, instances.count);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteProgram(this.program);
    gl.deleteProgram(this.glowProgram);
    gl.deleteProgram(this.compositeProgram);
    gl.deleteVertexArray(this.vao);
    gl.deleteVertexArray(this.glowVao);
    gl.deleteVertexArray(this.compositeVao);
    gl.deleteBuffer(this.quadBuffer);
    gl.deleteBuffer(this.instanceBuffer);
    gl.deleteBuffer(this.glowBuffer);
    if (this.glowTexture) gl.deleteTexture(this.glowTexture);
    if (this.glowFramebuffer) gl.deleteFramebuffer(this.glowFramebuffer);
  }
}
