import { useEffect, useRef, useState } from "react";
import { Icon } from "./ui";

const STAGES = [
  { key: "sign", label: "Sign (ECDSA)" },
  { key: "prove", label: "ZK Proof (Schnorr)" },
  { key: "verify", label: "Ledger Verify" },
  { key: "record", label: "Recorded" },
];

const ORDER = STAGES.map((s) => s.key);
const RANK = { "": 0, active: 1, done: 2, failed: 2 };
const STEP_MS = 230;

/*
 * status: { [stageKey]: "active" | "done" | "failed" }
 *
 * The parent may advance several stages in one update (e.g. verify + record
 * both "done" at once). To read well on a projector we reveal those changes
 * one stage at a time, in pipeline order. Resets (a stage moving backwards)
 * apply immediately.
 */
export default function Pipeline({ status }) {
  const [shown, setShown] = useState(status || {});
  const shownRef = useRef(shown);

  useEffect(() => {
    const target = status || {};
    const apply = (next) => {
      shownRef.current = next;
      setShown(next);
    };

    const current = shownRef.current;
    const changed = ORDER.filter((k) => (current[k] || "") !== (target[k] || ""));
    const regresses = changed.some((k) => RANK[target[k] || ""] < RANK[current[k] || ""]);

    if (changed.length <= 1 || regresses) {
      apply(target);
      return undefined;
    }

    let i = 0;
    let timer;
    const tick = () => {
      const key = changed[i++];
      apply({ ...shownRef.current, [key]: target[key] || "" });
      if (i < changed.length) timer = setTimeout(tick, STEP_MS);
    };
    tick();
    return () => clearTimeout(timer);
  }, [status]);

  return (
    <div className="pipeline" aria-label="Transaction pipeline">
      {STAGES.map((stage, i) => {
        const state = shown?.[stage.key] || "";
        const prevState = i > 0 ? shown?.[ORDER[i - 1]] || "" : "";
        const connectorClass =
          state === "failed" ? "filled failed" : prevState === "done" && state ? "filled" : "";
        return (
          <div key={stage.key} style={{ display: "contents" }}>
            {i > 0 && <span className={`connector ${connectorClass}`} />}
            <div className={`stage ${state}`}>
              <span className="stage-badge">
                {state === "done" ? (
                  <Icon name="check" size={14} />
                ) : state === "failed" ? (
                  <Icon name="x" size={14} />
                ) : (
                  i + 1
                )}
              </span>
              <span className="num">STAGE {i + 1}</span>
              <span className="name">{stage.label}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
