/**
 * Builds a tiny but genuine ONNX model, by hand-encoding the protobuf.
 *
 * This exists so the ONNX code path can be tested against real onnxruntime —
 * session creation, tensor shapes, output decoding — without downloading a
 * 14 MB classifier or depending on the network.
 *
 * Graph: images[1,3,S,S] -> GlobalAveragePool -> Flatten -> MatMul(W[3,C]) -> logits[1,C]
 * W is chosen so each input channel drives one output class, which makes the
 * expected output of a solid-colour image exactly predictable.
 */

// --- protobuf primitives ---------------------------------------------------

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

const join = (...parts: Buffer[]): Buffer => Buffer.concat(parts);
const tag = (field: number, wireType: number): Buffer => varint((field << 3) | wireType);
const varintField = (field: number, value: number): Buffer => join(tag(field, 0), varint(value));
const bytesField = (field: number, payload: Buffer): Buffer => join(tag(field, 2), varint(payload.length), payload);
const stringField = (field: number, text: string): Buffer => bytesField(field, Buffer.from(text, "utf8"));

// --- ONNX messages ---------------------------------------------------------

const FLOAT = 1;

/** TensorShapeProto.dim with a fixed dim_value. */
const dimension = (value: number): Buffer => bytesField(1, varintField(1, value));

function tensorType(shape: number[]): Buffer {
  const shapeMessage = join(...shape.map(dimension));
  return bytesField(1, join(varintField(1, FLOAT), bytesField(2, shapeMessage)));
}

const valueInfo = (name: string, shape: number[]): Buffer => join(stringField(1, name), bytesField(2, tensorType(shape)));

function graphNode(opType: string, inputs: string[], outputs: string[], name: string, attributes: Buffer[] = []): Buffer {
  return join(
    ...inputs.map((input) => stringField(1, input)),
    ...outputs.map((output) => stringField(2, output)),
    stringField(3, name),
    stringField(4, opType),
    ...attributes,
  );
}

/** AttributeProto with an integer value (type 2 = INT). */
const intAttribute = (name: string, value: number): Buffer =>
  bytesField(5, join(stringField(1, name), varintField(3, value), varintField(20, 2)));

function floatInitializer(name: string, dims: number[], values: number[]): Buffer {
  const raw = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => raw.writeFloatLE(value, index * 4));
  return join(
    ...dims.map((size) => varintField(1, size)),
    varintField(2, FLOAT),
    stringField(8, name),
    bytesField(9, raw),
  );
}

export interface TestModelOptions {
  /** Spatial size of the expected input, S in [1,3,S,S]. */
  inputSize?: number;
  /** Number of output classes. */
  classes?: number;
  /** Which output class each of the three input channels feeds. */
  channelToClass?: Record<number, number>;
  /**
   * Weight on that connection. Large values make the softmax over `classes`
   * peaky enough to produce realistic confidences.
   */
  weight?: number;
}

export function buildTestModel(options: TestModelOptions = {}): Buffer {
  const inputSize = options.inputSize ?? 8;
  const classes = options.classes ?? 200;
  const channelToClass = options.channelToClass ?? { 0: 15, 1: 18, 2: 11 };
  const weight = options.weight ?? 10;

  const weights = new Array<number>(3 * classes).fill(0);
  for (const [channel, klass] of Object.entries(channelToClass)) {
    weights[Number(channel) * classes + klass] = weight;
  }

  const graph = join(
    bytesField(1, graphNode("GlobalAveragePool", ["images"], ["pooled"], "pool")),
    bytesField(1, graphNode("Flatten", ["pooled"], ["flat"], "flatten", [intAttribute("axis", 1)])),
    bytesField(1, graphNode("MatMul", ["flat", "W"], ["logits"], "head")),
    stringField(2, "birdoe-test"),
    bytesField(5, floatInitializer("W", [3, classes], weights)),
    bytesField(11, valueInfo("images", [1, 3, inputSize, inputSize])),
    bytesField(12, valueInfo("logits", [1, classes])),
  );

  return join(
    varintField(1, 8), // ir_version
    stringField(2, "birdoe-test"),
    bytesField(7, graph),
    bytesField(8, join(stringField(1, ""), varintField(2, 13))), // opset 13
  );
}

/** True when a real onnxruntime-node build can be loaded on this machine. */
export async function onnxRuntimeAvailable(): Promise<boolean> {
  try {
    const specifier = "onnxruntime-node";
    await import(specifier);
    return true;
  } catch {
    return false;
  }
}
