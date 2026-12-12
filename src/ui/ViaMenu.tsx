import type { ViaPoint } from "../core/types";
import { viaName } from "../core/vias";
import { CloseIcon, TrashIcon } from "./icons";

interface Props {
  via: ViaPoint;
  /** Its number along the route (1 = the first one you pass). */
  n: number;
  onRemove: () => void;
  onClose: () => void;
}

/** Dialog shown after tapping a pass-through point on the map. */
export function ViaMenu({ via, n, onRemove, onClose }: Props) {
  return (
    <div className="menu-wrap" onClick={onClose}>
      <div className="menu" role="dialog" aria-label="Pass-through point" onClick={(e) => e.stopPropagation()}>
        <button className="x" onClick={onClose} aria-label="Close"><CloseIcon /></button>
        <div className="menu-title">{viaName(via)}</div>
        <div className="menu-sub">Pass-through point {n} · the route goes through here without stopping</div>
        <button className="menu-btn rm" onClick={onRemove}>
          <span className="ico"><TrashIcon /></span> Remove this point
        </button>
      </div>
    </div>
  );
}
