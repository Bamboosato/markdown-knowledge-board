import { isValidElement, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ComponentProps, MouseEvent, PointerEvent, ReactNode, Ref } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkMark } from "remark-mark-highlight";

import { MermaidBlock } from "./MermaidBlock";
import { getTaskLineIndexes } from "../lib/markdownTasks";
import { remarkSingleLineHighlight } from "../lib/remarkSingleLineHighlight";

type MarkdownCodeElementProps = {
  className?: string;
  children?: ReactNode;
};

export type MarkdownPreviewMode = "interactive" | "print";

type MarkdownPreviewProps = {
  markdown: string;
  mode?: MarkdownPreviewMode;
  printMermaidAsCode?: boolean;
  className?: string;
  previewRef?: Ref<HTMLDivElement>;
  onPreviewLinkClick?: (
    event: MouseEvent<HTMLAnchorElement>,
    href: string
  ) => void;
  onTaskToggle?: (lineIndex: number) => void;
};

export function MarkdownPreview({
  markdown,
  mode = "interactive",
  printMermaidAsCode = false,
  className = "mdPreview mdPreview-scroll",
  previewRef,
  onPreviewLinkClick,
  onTaskToggle,
}: MarkdownPreviewProps) {
  const draftLines = useMemo(() => markdown.split("\n"), [markdown]);
  const taskLineIndexes = useMemo(
    () => new Set(getTaskLineIndexes(markdown)),
    [markdown]
  );

  return (
    <div
      ref={previewRef}
      className={className}
      data-preview-mode={mode}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMark, remarkSingleLineHighlight]}
        components={{
          a: ({ href, onClick, ...props }) => {
            delete props.node;
            const linkProps: ComponentProps<"a"> = {
              ...props,
              href,
              onClick: (event) => {
                onClick?.(event);
                if (!event.defaultPrevented && href) {
                  onPreviewLinkClick?.(event, href);
                }
              },
            };
            return mode === "interactive" && href ? (
              <MarkdownPreviewLink {...linkProps} href={href} />
            ) : (
              <a {...linkProps} />
            );
          },
          input: ({ checked }) =>
            mode === "print" ? (
              <span className="print-task-checkbox" aria-hidden="true">
                {checked ? "☑" : "☐"}
              </span>
            ) : null,
          pre: ({ children }) => {
            const codeElement = Array.isArray(children)
              ? children[0]
              : children;
            if (isValidElement<MarkdownCodeElementProps>(codeElement)) {
              const languageMatch = /language-(\S+)/i.exec(
                codeElement.props.className ?? ""
              );
              const language = languageMatch?.[1]?.toLowerCase();
              if (language === "mermaid") {
                const code = String(
                  codeElement.props.children ?? ""
                ).replace(/\n$/, "");
                return <MermaidBlock code={code} printAsCode={printMermaidAsCode} forPrint={mode === "print"} />;
              }
            }
            return <pre>{children}</pre>;
          },
          li: ({ node, children, ...props }) => {
            const className = props.className ?? "";
            const isTask = className.includes("task-list-item");

            if (!isTask || mode === "print" || !onTaskToggle) {
              return <li className={className}>{children}</li>;
            }

            const startLine = (
              node as { position?: { start?: { line?: number } } }
            )?.position?.start?.line;
            const lineIndex =
              typeof startLine === "number" ? startLine - 1 : NaN;
            const isTaskLine =
              Number.isFinite(lineIndex) && taskLineIndexes.has(lineIndex);
            const lineText = isTaskLine ? draftLines[lineIndex] ?? "" : "";
            const checked = /^\s*[-*]\s*\[x\]\s+/i.test(lineText);

            return (
              <li className={className}>
                <button
                  type="button"
                  className="taskCheckbox"
                  role="checkbox"
                  aria-checked={checked}
                  aria-label={`${
                    checked ? "Mark task incomplete" : "Mark task complete"
                  }: ${getTaskLabelText(lineText)}`}
                  disabled={!Number.isFinite(lineIndex)}
                  onClick={() => {
                    if (Number.isFinite(lineIndex)) {
                      onTaskToggle(lineIndex);
                    }
                  }}
                >
                  {checked ? "☑" : "☐"}
                </button>
                <span className="taskText">{children}</span>
              </li>
            );
          },
        }}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}

function MarkdownPreviewLink({
  href,
  title,
  children,
  onClick,
  "aria-describedby": describedBy,
  ...props
}: ComponentProps<"a"> & { href: string }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();
  const opensSeparately = /^(?:https?:|\/\/)/i.test(href);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const tooltip = tooltipRef.current;
    if (!open || !anchor || !tooltip) {
      return;
    }

    const preview = anchor.closest("[data-preview-mode]");
    const positionTooltip = () => {
      const { clientWidth, clientHeight } = document.documentElement;
      const margin = 8;
      const anchorRect = anchor.getBoundingClientRect();
      const previewRect = preview?.getBoundingClientRect();
      const visibleTop = Math.max(0, previewRect?.top ?? 0);
      const visibleBottom = Math.min(clientHeight, previewRect?.bottom ?? clientHeight);
      tooltip.style.visibility =
        anchorRect.bottom > visibleTop && anchorRect.top < visibleBottom ? "" : "hidden";
      const { width, height } = tooltip.getBoundingClientRect();
      const fitsBelow = anchorRect.bottom + height <= clientHeight - margin;
      const top = fitsBelow ? anchorRect.bottom : anchorRect.top - height;
      const left = Math.min(anchorRect.left, clientWidth - width - margin);
      tooltip.style.left = `${Math.max(margin, left)}px`;
      tooltip.style.top = `${Math.max(margin, top)}px`;
    };

    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && tooltip.contains(event.target)) {
        return;
      }
      if (anchor.matches(":focus-visible")) {
        positionTooltip();
      } else {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };

    positionTooltip();
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("resize", positionTooltip);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("resize", positionTooltip);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [open, href, title]);

  function handlePointerLeave(event: PointerEvent) {
    const next = event.relatedTarget;
    if (next instanceof Node && (
      anchorRef.current?.contains(next) || tooltipRef.current?.contains(next)
    )) {
      return;
    }
    if (!anchorRef.current?.matches(":focus-visible")) {
      setOpen(false);
    }
  }

  return (
    <>
      <a
        {...props}
        ref={anchorRef}
        href={href}
        target={opensSeparately ? "_blank" : props.target}
        rel={opensSeparately ? "noopener noreferrer" : props.rel}
        aria-describedby={open ? [describedBy, tooltipId].filter(Boolean).join(" ") : describedBy}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") {
            setOpen(true);
          }
        }}
        onPointerLeave={handlePointerLeave}
        onFocus={(event) => setOpen(event.currentTarget.matches(":focus-visible"))}
        onBlur={() => setOpen(false)}
        onClick={(event) => {
          setOpen(false);
          onClick?.(event);
        }}
      >
        {children}
      </a>
      {open &&
        createPortal(
          <span
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            className="preview-link-tooltip"
            onPointerLeave={handlePointerLeave}
          >
            <span className="preview-link-tooltip-content">
              {title && <strong>{title}</strong>}
              {href}
            </span>
          </span>,
          document.body
        )}
    </>
  );
}

function getTaskLabelText(line: string): string {
  const text = line.replace(/^\s*[-*]\s*\[[ xX]\]\s+/, "").trim();
  return text || "Task";
}
