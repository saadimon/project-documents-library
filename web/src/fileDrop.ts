import { useEffect, useRef, useState } from "react";

/** The files in a drop. Folders are left out: a browser hands one over as an empty file that can't be read. */
function filesOf(data: DataTransfer): File[] {
  return [...data.items]
    .filter((i) => i.kind === "file" && !i.webkitGetAsEntry?.()?.isDirectory)
    .map((i) => i.getAsFile())
    .filter((f): f is File => f !== null);
}

/**
 * Takes files dropped anywhere in the window while `enabled`, so nobody has to aim at a box
 * (and a miss doesn't make the browser open the file in place of the app). Returns whether
 * files are being dragged over the window, to show where they will land. Other drags, such as
 * moving a task card, carry no files and are left alone.
 */
export function useFileDrop(enabled: boolean, onFiles: (files: File[]) => void): boolean {
  const [over, setOver] = useState(false);
  const handler = useRef(onFiles);
  handler.current = onFiles;

  useEffect(() => {
    if (!enabled) return;
    // dragenter and dragleave fire for every element crossed, so the window is left only when they balance.
    let depth = 0;
    const carriesFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const enter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth++;
      setOver(true);
    };
    const leave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setOver(false);
    };
    const allow = (e: DragEvent) => {
      if (carriesFiles(e)) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setOver(false);
      const files = filesOf(e.dataTransfer!);
      if (files.length) handler.current(files);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", allow);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", allow);
      window.removeEventListener("drop", drop);
      setOver(false);
    };
  }, [enabled]);

  return over;
}
