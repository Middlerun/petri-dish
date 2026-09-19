import vertSource from './shaders/node.vert';
import fragSource from './shaders/node.frag';
import { STRIDE_BYTES, type InstanceBuffer } from './Culler.js';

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
      throw new Error(
        'WebGL2 is unavailable in this webview. Check that hardware acceleration is enabled.',
      );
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
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.instanceBuffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    this.instanceCapacity = 0;

    // center (vec2), radius (float), fill (vec4 u8), params (vec4)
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

    gl.bindVertexArray(null);

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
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
    gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.quadBuffer);
    gl.deleteBuffer(this.instanceBuffer);
  }
}
