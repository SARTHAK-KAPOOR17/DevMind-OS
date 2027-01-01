/** `code`, **bold** and [2], a link to the second source. Everything else stays plain text. */
export const Inline = ({ text, onCite }) =>
  text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[\d+\])/).map((part, index) => {
    if (/^`.+`$/.test(part)) {
      return (
        <code key={index} className="rounded bg-white/10 px-1 py-0.5 font-mono text-[0.85em] text-white [overflow-wrap:anywhere]">
          {part.slice(1, -1)}
        </code>
      );
    }
    if (/^\*\*.+\*\*$/.test(part)) return <strong key={index} className="font-semibold text-white">{part.slice(2, -2)}</strong>;
    const number = /^\[(\d+)\]$/.exec(part)?.[1];
    if (!number) return part;
    return (
      <button
        key={index}
        type="button"
        onClick={() => onCite(Number(number))}
        aria-label={`Show source ${number}`}
        className="mx-0.5 inline-flex min-w-5 items-center justify-center rounded bg-cyber-cyan/15 px-1 align-baseline font-mono text-[11px] font-semibold text-cyber-cyan outline-none hover:bg-cyber-cyan/30 focus-visible:ring-2 focus-visible:ring-cyber-cyan"
      >
        {number}
      </button>
    );
  });

export const AnswerText = ({ text, onCite }) => {
  const blocks = [];
  for (const line of text.split('\n').map((item) => item.trim()).filter(Boolean)) {
    const item = /^(?:[-*]|\d+\.)\s+(.*)/.exec(line)?.[1];
    if (item === undefined) blocks.push(line);
    else if (Array.isArray(blocks.at(-1))) blocks.at(-1).push(item);
    else blocks.push([item]);
  }
  return (
    <div className="space-y-3 text-sm leading-relaxed text-slate-200">
      {blocks.map((block, index) =>
        Array.isArray(block) ? (
          <ul key={index} className="list-disc space-y-1.5 pl-5 marker:text-slate-500">
            {block.map((item, position) => (
              <li key={position}>
                <Inline text={item} onCite={onCite} />
              </li>
            ))}
          </ul>
        ) : (
          <p key={index}>
            <Inline text={block} onCite={onCite} />
          </p>
        )
      )}
    </div>
  );
};
