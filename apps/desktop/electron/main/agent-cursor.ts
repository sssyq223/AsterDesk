// Both renderers consume the same versioned CUA outline and hotspot.
// Attribution and license: plugins/computer-use/CURSOR-NOTICE.txt.
import shape from "../../../../plugins/computer-use/cursor-style.json";

export const AGENT_CURSOR = shape;
export const AGENT_CURSOR_PATH = shape.vertices.reduce((path, point, index, vertices) => {
  const next = (index + 1) % vertices.length;
  const end = vertices[next];
  const out = shape.outTangents[index], into = shape.inTangents[next];
  return path + ` C${point[0] + out[0]} ${point[1] + out[1]} ${end[0] + into[0]} ${end[1] + into[1]} ${end[0]} ${end[1]}`;
}, `M${shape.vertices[0].join(" ")}`) + " Z";
