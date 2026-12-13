import React, { forwardRef, useMemo, useEffect, useLayoutEffect, useState, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import { XHSTemplate, XHSConfig, XHS_FONT_SIZE_MAP, XHS_ASPECT_RATIO_MAP, DEFAULT_XHS_CONFIG } from '../types';

interface Padding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface XHSPreviewProps {
  content: string;
  template: XHSTemplate;
  config: XHSConfig;
  currentPage: number;
  onTotalPagesChange?: (total: number) => void;
}

/**
 * 页底安全余量：用于抵消字体异步加载、小数行高、margin 折叠带来的 1~2px 误差。
 * 注意：分页依据是真实 DOM 测量值，因此这里只需要很小的余量，
 * 旧实现用 40px 的余量去掩盖公式估算误差，反而无法阻止溢出。
 */
const PAGE_BOTTOM_SAFE_GAP = 8;
/** 溢出兜底的最大调整次数，避免极端内容造成无限重排 */
const MAX_OVERFLOW_RETRIES = 12;

/**
 * 将 Markdown 内容分割成不可分割的块
 * 确保代码块、列表、引用等不会被切断
 * 标题会和紧跟它的内容合并在一起
 */
function splitContentIntoBlocks(content: string): string[] {
  const lines = content.split('\n');
  const rawBlocks: string[] = [];
  let currentBlock: string[] = [];
  let inCodeBlock = false;
  let inList = false;

  const flushBlock = () => {
    if (currentBlock.length > 0) {
      rawBlocks.push(currentBlock.join('\n'));
      currentBlock = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedLine = line.trim();

    // 代码块开始/结束
    if (trimmedLine.startsWith('```')) {
      if (inCodeBlock) {
        currentBlock.push(line);
        flushBlock();
        inCodeBlock = false;
      } else {
        flushBlock();
        currentBlock.push(line);
        inCodeBlock = true;
      }
      continue;
    }

    if (inCodeBlock) {
      currentBlock.push(line);
      continue;
    }

    // 空行
    if (trimmedLine === '') {
      if (inList) {
        flushBlock();
        inList = false;
      } else if (currentBlock.length > 0) {
        flushBlock();
      }
      continue;
    }

    // 标题
    if (/^#{1,6}\s/.test(trimmedLine)) {
      flushBlock();
      rawBlocks.push(line);
      inList = false;
      continue;
    }

    // 分隔线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmedLine)) {
      flushBlock();
      rawBlocks.push(line);
      inList = false;
      continue;
    }

    // 引用块
    if (trimmedLine.startsWith('>')) {
      if (currentBlock.length > 0 && !currentBlock[0].trim().startsWith('>')) {
        flushBlock();
      }
      currentBlock.push(line);
      continue;
    }

    // 列表项
    if (/^[-*+]\s/.test(trimmedLine) || /^\d+\.\s/.test(trimmedLine)) {
      if (!inList && currentBlock.length > 0) {
        flushBlock();
      }
      currentBlock.push(line);
      inList = true;
      continue;
    }

    // 普通段落
    if (inList) {
      flushBlock();
      inList = false;
    }
    currentBlock.push(line);
  }

  flushBlock();

  // 将标题和紧跟它的内容合并
  const blocks: string[] = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    const block = rawBlocks[i];
    const trimmed = block.trim();

    // 如果是标题，尝试和下一个块合并
    if (/^#{1,6}\s/.test(trimmed) && i + 1 < rawBlocks.length) {
      const nextBlock = rawBlocks[i + 1];
      // 下一个块不是标题和分隔线时，合并
      if (!/^#{1,6}\s/.test(nextBlock.trim()) && !/^(-{3,}|\*{3,}|_{3,})$/.test(nextBlock.trim())) {
        blocks.push(block + '\n\n' + nextBlock);
        i++; // 跳过下一个块
        continue;
      }
    }
    blocks.push(block);
  }

  return blocks.filter(b => b.trim() !== '');
}

const NON_SPLITTABLE = /^(#{1,6}\s|>|```|[-*+]\s|\d+\.\s|(-{3,}|\*{3,}|_{3,})$)/;
const BREAK_CHARS = /[。！？；\n,.!?;，、：:]/;

/** 只有纯文本段落允许被二次拆分（代码块/列表/引用/标题拆分会破坏 Markdown 结构） */
function isSplittableParagraph(block: string): boolean {
  const trimmed = block.trim();
  if (!trimmed || trimmed.includes('\n\n')) return false;
  return !NON_SPLITTABLE.test(trimmed);
}

/**
 * 把一个超出单页高度的纯文本段落从靠近中点的自然断点拆成两段。
 * 代价是两段之间多一个段落间距，但可以保证文字不会被 overflow:hidden 裁掉而永久丢失。
 */
function splitLongParagraph(block: string): [string, string] | null {
  const text = block.trim();
  if (text.length < 2) return null;

  const mid = Math.floor(text.length / 2);
  let cut = -1;
  const radius = Math.min(40, text.length);
  for (let r = 0; r <= radius && cut < 0; r++) {
    for (const idx of [mid - r, mid + r]) {
      if (idx > 0 && idx < text.length && BREAK_CHARS.test(text[idx])) {
        cut = idx + 1;
        break;
      }
    }
  }
  if (cut < 0) cut = mid;

  // 避免把 **加粗** / [链接]() 这类行内标记从中间切开
  const left = text.slice(0, cut);
  const openBold = (left.match(/\*\*/g) || []).length % 2 !== 0;
  const openLink = (left.match(/\[/g) || []).length !== (left.match(/\]/g) || []).length;
  if (openBold || openLink) {
    const fallback = text.indexOf(' ', cut);
    cut = fallback > 0 && fallback < text.length - 1 ? fallback + 1 : mid;
  }

  const first = text.slice(0, cut).replace(/\n+$/, '');
  const second = text.slice(cut).replace(/^\n+/, '');
  if (!first || !second || first === text || second === text) return null;
  return [first, second];
}

const XHSPreview = forwardRef<HTMLDivElement, XHSPreviewProps>(({
  content,
  template,
  config,
  onTotalPagesChange,
}, ref) => {
  const measureContainerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const overflowRetriesRef = useRef(0);

  // blocks 用 state 保存，因为「单个块仍超出一页」时需要把它拆成两块后重新测量
  const [blocks, setBlocks] = useState<string[]>(() => splitContentIntoBlocks(content));
  // 每个块的真实渲染高度，来自隐藏测量容器
  const [heights, setHeights] = useState<number[]>([]);
  // 分页结果：每页是若干块的数组
  const [pageBlocks, setPageBlocks] = useState<string[][]>([]);

  // 合并 forwardRef 与内部 ref，供导出与溢出检测共用
  const setListRef = (node: HTMLDivElement | null) => {
    listRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = node;
  };

  // 获取当前颜色变体
  const colorVariant = useMemo(() => {
    return template.colorVariants.find(v => v.id === config.colorVariantId) || template.colorVariants[0];
  }, [template, config.colorVariantId]);

  // 获取尺寸
  const dimensions = XHS_ASPECT_RATIO_MAP[config.aspectRatio];
  const fontSizes = XHS_FONT_SIZE_MAP[config.bodyFontSize];
  const titleFontSizes = XHS_FONT_SIZE_MAP[config.titleFontSize];

  /**
   * 解析模板容器自身的 padding（模板基准留白）。
   * 模板基本都定义了 padding（如 '40px 28px'），这是模板设计的一部分，不能直接丢弃。
   */
  const templatePadding = useMemo<Padding | null>(() => {
    const p = template.styles.container.padding;
    if (typeof p === 'string') {
      const parts = p.split(' ').map(v => parseInt(v) || 0);
      return {
        top: parts[0] || 0,
        right: parts[1] ?? parts[0] ?? 0,
        bottom: parts[2] ?? parts[0] ?? 0,
        left: parts[3] ?? parts[1] ?? parts[0] ?? 0,
      };
    }
    if (typeof p === 'number') {
      return { top: p, right: p, bottom: p, left: p };
    }
    return null;
  }, [template.styles.container.padding]);

  /**
   * 生效的 padding = 模板基准留白 + 用户在「内边距」滑块上相对默认值的增减量。
   * 这样滑块真正生效，又保留各模板上下/左右留白不等的设计差异。
   * 最小 8px，避免极端值把内容区压到不可读。
   */
  const containerPadding = useMemo<Padding>(() => {
    if (!templatePadding) {
      const p = Math.max(8, config.padding);
      return { top: p, right: p, bottom: p, left: p };
    }
    const offset = config.padding - DEFAULT_XHS_CONFIG.padding;
    const clamp = (v: number) => Math.max(8, v);
    return {
      top: clamp(templatePadding.top + offset),
      right: clamp(templatePadding.right + offset),
      bottom: clamp(templatePadding.bottom + offset),
      left: clamp(templatePadding.left + offset),
    };
  }, [templatePadding, config.padding]);

  // 卡片内容区尺寸（box-sizing: border-box，height:100% 的内层 div 高度即此值）
  const contentHeight = dimensions.height - containerPadding.top - containerPadding.bottom;
  const contentWidth = dimensions.width - containerPadding.left - containerPadding.right;

  // 卡片基础样式
  const cardBaseStyle: React.CSSProperties = useMemo(() => ({
    width: `${dimensions.width}px`,
    height: `${dimensions.height}px`,
    background: colorVariant.background,
    color: colorVariant.primary,
    textAlign: config.textAlign,
    lineHeight: config.lineHeight,
    letterSpacing: `${config.letterSpacing}px`,
    overflow: 'hidden',
    position: 'relative',
    ...template.styles.container,
    // 必须放在模板样式展开之后：否则模板自带的 padding 会覆盖「内边距」滑块
    padding: `${containerPadding.top}px ${containerPadding.right}px ${containerPadding.bottom}px ${containerPadding.left}px`,
    boxShadow: '0 8px 16px -4px rgba(0, 0, 0, 0.1)',
    marginBottom: '32px',
    flexShrink: 0,
  }), [dimensions, config, colorVariant, template.styles.container, containerPadding]);

  // 标题样式
  const titleStyle: React.CSSProperties = useMemo(() => ({
    ...template.styles.title,
    fontSize: titleFontSizes.title,
    color: colorVariant.primary,
  }), [template.styles.title, titleFontSizes.title, colorVariant.primary]);

  // 正文样式
  const bodyStyle: React.CSSProperties = useMemo(() => ({
    ...template.styles.body,
    fontSize: fontSizes.body,
    color: colorVariant.secondary || colorVariant.primary,
  }), [template.styles.body, fontSizes.body, colorVariant]);

  // Markdown 渲染组件（测量容器与最终卡片共用，保证高度一致）
  const components = useMemo(() => ({
    h1: ({ children }: any) => <h1 style={titleStyle} className="xhs-heading">{children}</h1>,
    h2: ({ children }: any) => (
      <h2 className="xhs-heading" style={{
        ...template.styles.heading,
        fontSize: `calc(${titleFontSizes.title} * 0.85)`,
        borderColor: colorVariant.accent || colorVariant.primary,
      }}>{children}</h2>
    ),
    h3: ({ children }: any) => (
      <h3 className="xhs-heading" style={{
        ...template.styles.heading,
        fontSize: `calc(${titleFontSizes.title} * 0.75)`,
        borderColor: colorVariant.accent || colorVariant.primary,
      }}>{children}</h3>
    ),
    h4: ({ children }: any) => (
      <h4 className="xhs-heading" style={{
        ...template.styles.heading,
        fontSize: `calc(${titleFontSizes.title} * 0.65)`,
        marginTop: '20px',
        marginBottom: '10px',
        borderColor: colorVariant.accent || colorVariant.primary,
      }}>{children}</h4>
    ),
    h5: ({ children }: any) => (
      <h5 className="xhs-heading" style={{
        ...template.styles.heading,
        fontSize: `calc(${titleFontSizes.title} * 0.55)`,
        marginTop: '16px',
        marginBottom: '8px',
        borderColor: colorVariant.accent || colorVariant.primary,
      }}>{children}</h5>
    ),
    h6: ({ children }: any) => (
      <h6 className="xhs-heading" style={{
        ...template.styles.heading,
        fontSize: `calc(${titleFontSizes.title} * 0.5)`,
        marginTop: '16px',
        marginBottom: '8px',
        borderColor: colorVariant.accent || colorVariant.primary,
      }}>{children}</h6>
    ),
    p: ({ children }: any) => (
      <p style={{ ...bodyStyle, marginBottom: '16px' }}>{children}</p>
    ),
    ul: ({ children }: any) => (
      <ul style={{ ...template.styles.list, color: colorVariant.secondary || colorVariant.primary }}>{children}</ul>
    ),
    ol: ({ children }: any) => (
      <ol style={{ ...template.styles.list, color: colorVariant.secondary || colorVariant.primary }}>{children}</ol>
    ),
    li: ({ children }: any) => (
      <li style={{ ...template.styles.listItem, fontSize: fontSizes.body }}>{children}</li>
    ),
    blockquote: ({ children }: any) => (
      <blockquote style={{
        ...template.styles.blockquote,
        borderColor: colorVariant.accent || colorVariant.primary,
        color: colorVariant.secondary || colorVariant.primary,
      }}>{children}</blockquote>
    ),
    code: ({ inline, children }: any) => {
      if (inline) {
        return <code style={{ ...template.styles.code, color: colorVariant.accent || colorVariant.primary }}>{children}</code>;
      }
      return (
        <pre style={{ ...template.styles.code, padding: '16px', borderRadius: '8px', overflow: 'auto', fontSize: '0.85em', margin: '16px 0' }}>
          <code>{children}</code>
        </pre>
      );
    },
    a: ({ children, href }: any) => (
      <a href={href} style={{ ...template.styles.link, color: colorVariant.accent || colorVariant.primary }}>{children}</a>
    ),
    strong: ({ children }: any) => {
      const isDarkTemplate = template.id === 'dynamic';
      const strongStyle = isDarkTemplate
        ? { ...template.styles.strong, color: colorVariant.primary }
        : template.styles.strong;
      return <strong style={strongStyle}>{children}</strong>;
    },
    hr: () => (
      <hr style={{ ...template.styles.divider, border: 'none', backgroundColor: colorVariant.accent || colorVariant.secondary || colorVariant.primary, opacity: 0.2 }} />
    ),
    img: ({ src, alt }: any) => (
      <div style={{ margin: '20px 0', textAlign: 'center' as const }}>
        <img src={src} alt={alt} style={{ maxWidth: '100%', height: 'auto', borderRadius: '4px' }} />
        {alt && <p style={{ fontSize: '12px', color: colorVariant.secondary, marginTop: '8px', opacity: 0.8 }}>{alt}</p>}
      </div>
    ),
  }), [template, colorVariant, titleFontSizes, fontSizes, bodyStyle, titleStyle]);

  // 内容变化时重新分块，并重置兜底计数
  useEffect(() => {
    setBlocks(splitContentIntoBlocks(content));
    overflowRetriesRef.current = 0;
  }, [content]);

  // 1) 用与卡片一致的样式渲染所有块，读取真实高度（替代原来的公式估算）
  useLayoutEffect(() => {
    const container = measureContainerRef.current;
    if (!container) return;
    const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-measure-block]'));
    const next = nodes.map(node => node.getBoundingClientRect().height);
    setHeights(prev =>
      prev.length === next.length && prev.every((h, i) => Math.abs(h - next[i]) < 0.5) ? prev : next
    );
  }, [blocks, components, contentWidth, config.lineHeight, config.letterSpacing, config.textAlign, fontSizes, titleFontSizes]);

  // 2) 依据真实高度贪心分页
  useLayoutEffect(() => {
    if (heights.length !== blocks.length) return;
    const usable = contentHeight - PAGE_BOTTOM_SAFE_GAP;
    const result: string[][] = [];
    let current: string[] = [];
    let currentHeight = 0;

    blocks.forEach((block, i) => {
      const blockHeight = heights[i];
      if (current.length > 0 && currentHeight + blockHeight > usable) {
        result.push(current);
        current = [block];
        currentHeight = blockHeight;
      } else {
        current.push(block);
        currentHeight += blockHeight;
      }
    });
    if (current.length > 0) result.push(current);
    if (result.length === 0) result.push(blocks.length > 0 ? [blocks[0]] : ['']);

    setPageBlocks(result);
    onTotalPagesChange?.(result.length);
  }, [blocks, heights, contentHeight, onTotalPagesChange]);

  // 3) 渲染后兜底：真实卡片仍然溢出时，把最后一个块挪到下一页；
  //    若整页只有一个块且仍溢出，则拆分该纯文本段落，重新测量分页。
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || pageBlocks.length === 0 || heights.length !== blocks.length) return;

    const cards = list.querySelectorAll<HTMLElement>('.xhs-card');
    for (let i = 0; i < cards.length; i++) {
      const inner = cards[i].firstElementChild as HTMLElement | null;
      if (!inner || inner.scrollHeight <= inner.clientHeight + 1) continue;

      if (overflowRetriesRef.current >= MAX_OVERFLOW_RETRIES) {
        console.warn('[XHSPreview] 页面内容仍溢出，已停止自动调整');
        return;
      }
      overflowRetriesRef.current += 1;

      const page = pageBlocks[i];
      const next = pageBlocks.map(p => [...p]);
      if (page.length > 1) {
        const moved = next[i].pop()!;
        if (next[i + 1]) next[i + 1].unshift(moved);
        else next.push([moved]);
        setPageBlocks(next);
        onTotalPagesChange?.(next.length);
      } else if (isSplittableParagraph(page[0])) {
        const parts = splitLongParagraph(page[0]);
        if (!parts) return;
        setBlocks(prev => {
          const idx = prev.indexOf(page[0]);
          if (idx < 0) return prev;
          return [...prev.slice(0, idx), ...parts, ...prev.slice(idx + 1)];
        });
      }
      return; // 一次只调整一处，等下一轮重新测量/渲染后再判断
    }
  }, [pageBlocks, blocks, heights, onTotalPagesChange]);

  return (
    <>
      {/* 标题内 strong 样式重置 */}
      <style>{`
        .xhs-heading strong {
          color: inherit !important;
          background: none !important;
          background-color: transparent !important;
          border: none !important;
          box-shadow: none !important;
          padding: 0 !important;
        }
      `}</style>

      {/* 隐藏测量容器：宽度/字体/行高/字间距/对齐与卡片内容区完全一致，
          每个块用 flow-root 建立 BFC，使内部 margin 完整计入测量高度 */}
      <div
        ref={measureContainerRef}
        aria-hidden="true"
        style={{
          position: 'absolute',
          left: '-100000px',
          top: 0,
          visibility: 'hidden',
          pointerEvents: 'none',
          boxSizing: 'border-box',
          width: `${contentWidth}px`,
          padding: 0,
          fontFamily: template.styles.container.fontFamily || template.styles.body.fontFamily || 'inherit',
          fontSize: fontSizes.body,
          lineHeight: config.lineHeight,
          letterSpacing: `${config.letterSpacing}px`,
          textAlign: config.textAlign,
        }}
      >
        {blocks.map((block, i) => (
          <div key={i} data-measure-block={i} style={{ display: 'flow-root', width: '100%' }}>
            <ReactMarkdown components={components}>{block}</ReactMarkdown>
          </div>
        ))}
      </div>

      {/* 预览内容 */}
      <div
        ref={setListRef}
        className="xhs-preview-list flex flex-col items-center pb-20 w-full"
      >
        {pageBlocks.map((blocksOfPage, pageIndex) => (
          <div key={pageIndex} className="relative group xhs-page" data-page={pageIndex + 1}>
            <div style={cardBaseStyle} className="xhs-card">
              <div style={{ height: '100%', overflow: 'hidden' }}>
                <ReactMarkdown components={components}>
                  {blocksOfPage.join('\n\n')}
                </ReactMarkdown>
              </div>
            </div>
          </div>
        ))}
      </div>
    </>
  );
});

XHSPreview.displayName = 'XHSPreview';

export default XHSPreview;
