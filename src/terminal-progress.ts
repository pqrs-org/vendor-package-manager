import { stripVTControlCharacters } from "node:util";

type Terminal = {
  columns?: number;
  write: (text: string) => unknown;
};

type Row = {
  title: string;
  percent: number;
  status: string;
  finished: boolean;
};

export function terminalPackageProgress(terminal: Terminal) {
  const active = new Set<Row>();
  const started: Row[] = [];
  let printed = 0;
  let drawn = 0;

  function redraw() {
    const columns = (terminal.columns || 80) - 1;
    const labelWidth = Math.min(48, Math.floor(columns * 0.57));
    const barWidth = Math.max(0, Math.min(40, columns - labelWidth - 15));
    // Only commit a contiguous run of finished rows to the terminal log.
    const rows: Row[] = [];
    for (let row = started[printed]; row?.finished; row = started[++printed]) {
      rows.push(row);
    }
    rows.push(...active);

    const lines = rows.map(({ title, percent, status }) => {
      const label = title.length > labelWidth ? `${title.slice(0, labelWidth - 1)}…` : title;
      const bar = "#".repeat(Math.floor((barWidth * percent) / 100)).padEnd(barWidth);
      return `\x1b[2K${`${label.padEnd(labelWidth)}  ${bar}  ${status}`.slice(0, columns)}\n`;
    });
    const obsolete = drawn - lines.length;
    const clear = obsolete > 0 ? `${"\x1b[2K\n".repeat(obsolete)}\x1b[${obsolete}F` : "";
    terminal.write((drawn ? `\x1b[${drawn}F` : "") + lines.join("") + clear);
    drawn = active.size;
  }

  return (title: string) => {
    const row: Row = {
      title: stripVTControlCharacters(title).replaceAll(/[\r\n\t]/g, " "),
      percent: 0,
      status: "Preparing",
      finished: false,
    };
    started.push(row);
    active.add(row);
    redraw();

    return {
      status(status: string) {
        row.status = status;
        redraw();
      },
      received(percent: number) {
        if (percent > row.percent) {
          row.percent = percent;
          redraw();
        }
      },
      finish(success: boolean) {
        if (success) {
          row.percent = 100;
        }
        row.status = success ? (row.status === "Cached" ? "Cached" : "Ready") : "Failed";
        row.finished = true;
        active.delete(row);
        redraw();
      },
    };
  };
}
