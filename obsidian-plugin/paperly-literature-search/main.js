const { ItemView, Notice, Plugin } = require("obsidian");

const VIEW_TYPE = "paperly-literature-search";
const PROTOCOL_ACTION = "paperly-literature-search";
const LIBRARY_ROOT = "Paperly 文献数据库";
const PAPER_FOLDER = `${LIBRARY_ROOT}/文献/`;
const SVG_NS = "http://www.w3.org/2000/svg";

const NODE_TYPES = {
  paper: { label: "文献", color: "#2E7D32" },
  note: { label: "笔记", color: "#00A6A6" },
  keyword: { label: "关键词", color: "#E69F00" },
  year: { label: "年份", color: "#4C78A8" },
  affiliation: { label: "第一作者单位", color: "#8E5EA2" },
  venue: { label: "期刊 / 会议", color: "#D1495B" }
};

function normalize(value) {
  return String(value ?? "").normalize("NFKC").replace(/\s+/g, " ").trim();
}

function searchText(value) {
  return normalize(value).toLocaleLowerCase("zh-CN");
}

function asList(value) {
  if (Array.isArray(value)) return value.map(normalize).filter(Boolean);
  return normalize(value)
    .split(/\s*(?:,|，|;|；)\s*/)
    .map(normalize)
    .filter(Boolean);
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function truncate(value, maxLength = 28) {
  const text = normalize(value);
  return text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 1))}…` : text;
}

function entityId(type, value) {
  return `${type}:${searchText(value)}`;
}

function hashText(value) {
  let hash = 2166136261;
  for (const character of String(value || "")) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function paperEntities(paper) {
  return unique([
    ...paper.keywords.map(value => entityId("keyword", value)),
    paper.year ? entityId("year", paper.year) : "",
    paper.affiliation ? entityId("affiliation", paper.affiliation) : "",
    paper.venue ? entityId("venue", paper.venue) : ""
  ]);
}

function matchesPaper(paper, filters) {
  const keyword = searchText(filters.keyword);
  const year = normalize(filters.year);
  const title = searchText(filters.title);
  const affiliation = searchText(filters.affiliation);
  const venue = searchText(filters.venue);
  return (!keyword || paper.keywords.some(value => searchText(value).includes(keyword)))
    && (!year || normalize(paper.year) === year)
    && (!title || searchText(paper.title).includes(title) || searchText(paper.shortTitle).includes(title))
    && (!affiliation || searchText(paper.affiliation).includes(affiliation))
    && (!venue || searchText(paper.venue).includes(venue));
}

function svgElement(tagName, attributes = {}) {
  const element = document.createElementNS(SVG_NS, tagName);
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, String(value));
  }
  return element;
}

class PaperlyLiteratureSearchView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.papers = [];
    this.notes = [];
    this.results = [];
    this.focusPaper = null;
    this.filters = { keyword: "", year: "", title: "", affiliation: "", venue: "" };
    this.inputs = {};
    this.viewBox = null;
    this.fullBounds = null;
    this.dragState = null;
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return "Paperly 文献节点查询";
  }

  getIcon() {
    return "network";
  }

  async onOpen() {
    this.buildInterface();
    await this.loadPapers();
    this.runSearch();
  }

  async onClose() {
    this.containerEl.empty();
  }

  async setFilters(filters = {}) {
    this.filters = {
      keyword: normalize(filters.keyword),
      year: normalize(filters.year),
      title: normalize(filters.title),
      affiliation: normalize(filters.affiliation),
      venue: normalize(filters.venue)
    };
    for (const [key, input] of Object.entries(this.inputs)) {
      input.value = this.filters[key] || "";
    }
    await this.loadPapers();
    this.runSearch();
  }

  buildInterface() {
    this.containerEl.empty();
    this.containerEl.addClass("paperly-node-search-view");
    const root = this.containerEl.createDiv({ cls: "paperly-node-search-root" });
    const header = root.createDiv({ cls: "paperly-node-search-header" });
    const titleWrap = header.createDiv();
    titleWrap.createEl("h2", { text: "Paperly 文献节点查询" });
    titleWrap.createEl("p", { text: "组合查询文献，并在专用关系图中聚焦命中节点。" });

    const toolbar = root.createDiv({ cls: "paperly-node-search-toolbar" });
    const fields = [
      ["keyword", "关键词", "例如：开集"],
      ["year", "年份", "例如：2026"],
      ["title", "文献名称", "支持简称或完整名称"],
      ["affiliation", "第一作者单位", "例如：电子科技大学"],
      ["venue", "期刊 / 会议", "例如：IEEE TIFS"]
    ];
    for (const [key, label, placeholder] of fields) {
      const field = toolbar.createEl("label");
      field.createEl("span", { text: label });
      const input = field.createEl("input", { attr: { placeholder } });
      input.value = this.filters[key] || "";
      input.addEventListener("keydown", event => {
        if (event.key === "Enter") this.runSearch();
      });
      this.inputs[key] = input;
    }
    const searchButton = toolbar.createEl("button", {
      text: "查询节点",
      cls: "mod-cta paperly-node-search-submit"
    });
    searchButton.addEventListener("click", () => this.runSearch());

    const body = root.createDiv({ cls: "paperly-node-search-body" });
    const sidebar = body.createDiv({ cls: "paperly-node-search-results" });
    const resultsHead = sidebar.createDiv({ cls: "paperly-node-search-results-head" });
    resultsHead.createEl("strong", { text: "查询结果" });
    this.resultCountEl = resultsHead.createEl("span", { text: "0 篇" });
    this.resultListEl = sidebar.createDiv({ cls: "paperly-node-search-result-list" });

    const graphPane = body.createDiv({ cls: "paperly-node-search-graph-pane" });
    const graphTools = graphPane.createDiv({ cls: "paperly-node-search-graph-tools" });
    this.graphStatusEl = graphTools.createEl("span", { text: "正在读取文献节点…" });
    const controls = graphTools.createDiv({ cls: "paperly-node-search-graph-controls" });
    const focusButton = controls.createEl("button", { text: "聚焦节点" });
    focusButton.addEventListener("click", () => this.focusCurrentNode());
    const fitButton = controls.createEl("button", { text: "显示全部" });
    fitButton.addEventListener("click", () => this.fitGraph());

    this.graphHostEl = graphPane.createDiv({ cls: "paperly-node-search-graph" });
    this.svg = svgElement("svg", {
      role: "img",
      "aria-label": "Paperly 文献节点关系图"
    });
    this.graphHostEl.appendChild(this.svg);
    this.installGraphInteractions();

    const legend = graphPane.createDiv({ cls: "paperly-node-search-legend" });
    for (const [type, definition] of Object.entries(NODE_TYPES)) {
      const item = legend.createDiv({ cls: "paperly-node-search-legend-item" });
      const swatch = item.createSpan({ cls: "paperly-node-search-legend-swatch" });
      swatch.style.backgroundColor = definition.color;
      item.createSpan({ text: definition.label, attr: { "data-type": type } });
    }
  }

  installGraphInteractions() {
    this.svg.addEventListener("wheel", event => {
      if (!this.viewBox) return;
      event.preventDefault();
      const rect = this.svg.getBoundingClientRect();
      const pointerX = this.viewBox.x + ((event.clientX - rect.left) / Math.max(1, rect.width)) * this.viewBox.width;
      const pointerY = this.viewBox.y + ((event.clientY - rect.top) / Math.max(1, rect.height)) * this.viewBox.height;
      const factor = event.deltaY < 0 ? 0.86 : 1.16;
      const width = Math.min(Math.max(this.viewBox.width * factor, 260), 3600);
      const height = Math.min(Math.max(this.viewBox.height * factor, 180), 2400);
      const ratioX = (pointerX - this.viewBox.x) / this.viewBox.width;
      const ratioY = (pointerY - this.viewBox.y) / this.viewBox.height;
      this.setViewBox({
        x: pointerX - ratioX * width,
        y: pointerY - ratioY * height,
        width,
        height
      });
    }, { passive: false });
    this.svg.addEventListener("pointerdown", event => {
      if (!this.viewBox || event.button !== 0) return;
      this.dragState = {
        x: event.clientX,
        y: event.clientY,
        viewBox: { ...this.viewBox }
      };
      this.svg.setPointerCapture(event.pointerId);
      this.svg.classList.add("is-dragging");
    });
    this.svg.addEventListener("pointermove", event => {
      if (!this.dragState) return;
      const rect = this.svg.getBoundingClientRect();
      const deltaX = (event.clientX - this.dragState.x) / Math.max(1, rect.width) * this.dragState.viewBox.width;
      const deltaY = (event.clientY - this.dragState.y) / Math.max(1, rect.height) * this.dragState.viewBox.height;
      this.setViewBox({
        ...this.dragState.viewBox,
        x: this.dragState.viewBox.x - deltaX,
        y: this.dragState.viewBox.y - deltaY
      });
    });
    const stopDragging = event => {
      if (!this.dragState) return;
      this.dragState = null;
      this.svg.releasePointerCapture?.(event.pointerId);
      this.svg.classList.remove("is-dragging");
    };
    this.svg.addEventListener("pointerup", stopDragging);
    this.svg.addEventListener("pointercancel", stopDragging);
  }

  async loadPapers() {
    const files = this.app.vault.getMarkdownFiles().filter(file => file.path.startsWith(PAPER_FOLDER));
    this.papers = files.filter(file => !file.path.includes("/笔记/")).map(file => {
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
      if (normalize(frontmatter.paperly_type) !== "literature") return null;
      const title = normalize(frontmatter.title) || file.basename;
      return {
        id: file.path,
        paperlyId: normalize(frontmatter.paperly_id),
        file,
        title,
        shortTitle: normalize(frontmatter.short_title) || truncate(title, 32),
        keywords: asList(frontmatter.keywords),
        year: normalize(frontmatter.year),
        affiliation: normalize(frontmatter.first_affiliation),
        venue: normalize(frontmatter.journal)
      };
    }).filter(Boolean);
    this.notes = files.filter(file => file.path.includes("/笔记/")).map(file => {
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
      if (normalize(frontmatter.paperly_type) !== "note") return null;
      return {
        id: file.path,
        file,
        label: normalize(frontmatter.short_title) || file.basename,
        title: normalize(frontmatter.title) || file.basename,
        parentPaperId: normalize(frontmatter.parent_paper_id),
        parentPaperName: normalize(frontmatter.parent_paper_name)
      };
    }).filter(Boolean);
  }

  collectFilters() {
    return Object.fromEntries(Object.entries(this.inputs).map(([key, input]) => [key, normalize(input.value)]));
  }

  runSearch() {
    this.filters = this.collectFilters();
    this.results = this.papers.filter(paper => matchesPaper(paper, this.filters));
    if (!this.results.some(paper => paper.id === this.focusPaper?.id)) {
      this.focusPaper = this.results[0] || null;
    }
    this.renderResults();
    this.renderGraph();
  }

  renderResults() {
    this.resultCountEl.setText(`${this.results.length} 篇`);
    this.resultListEl.empty();
    if (!this.results.length) {
      const empty = this.resultListEl.createDiv({ cls: "paperly-node-search-empty" });
      empty.createEl("strong", { text: "没有找到匹配文献" });
      empty.createEl("span", { text: "可以减少查询条件，或先从 Paperly 同步文献库。" });
      return;
    }
    for (const paper of this.results) {
      const button = this.resultListEl.createEl("button", {
        cls: `paperly-node-search-result${paper.id === this.focusPaper?.id ? " is-active" : ""}`
      });
      button.createEl("strong", { text: paper.shortTitle });
      button.createEl("span", { text: truncate(paper.title, 54), attr: { title: paper.title } });
      button.createEl("small", {
        text: [paper.year, paper.venue].filter(Boolean).join(" · ") || "未填写年份与期刊 / 会议"
      });
      button.addEventListener("click", () => {
        if (paper.id === this.focusPaper?.id) return;
        this.focusPaper = paper;
        this.renderResults();
        this.renderGraph();
      });
      button.addEventListener("dblclick", () => this.app.workspace.getLeaf(false).openFile(paper.file));
    }
  }

  buildGraph() {
    const focus = this.focusPaper;
    if (!focus) return { nodes: [], edges: [], focus: null };
    const focusEntityIds = new Set(paperEntities(focus));
    const resultIds = new Set(this.results.map(paper => paper.id));
    const related = this.papers
      .filter(paper => paper.id !== focus.id && paperEntities(paper).some(id => focusEntityIds.has(id)))
      .sort((left, right) => {
        const leftScore = paperEntities(left).filter(id => focusEntityIds.has(id)).length;
        const rightScore = paperEntities(right).filter(id => focusEntityIds.has(id)).length;
        return rightScore - leftScore || left.shortTitle.localeCompare(right.shortTitle, "zh-CN");
      });
    const candidates = unique([
      focus.id,
      ...this.results.map(paper => paper.id),
      ...related.map(paper => paper.id)
    ]).slice(0, 52);
    const candidateIds = new Set(candidates);
    const displayedPapers = this.papers.filter(paper => candidateIds.has(paper.id));
    const nodes = [];
    const edges = [];
    const entityNodes = new Map();
    const directEntityIds = new Set(paperEntities(focus));

    for (const paper of displayedPapers) {
      nodes.push({
        id: `paper:${paper.id}`,
        type: "paper",
        label: paper.shortTitle,
        title: paper.title,
        paper,
        relevance: paper.id === focus.id ? "focus" : resultIds.has(paper.id) ? "match" : "related"
      });
      const entities = [
        ...paper.keywords.map(value => ({ type: "keyword", value })),
        ...(paper.year ? [{ type: "year", value: paper.year }] : []),
        ...(paper.affiliation ? [{ type: "affiliation", value: paper.affiliation }] : []),
        ...(paper.venue ? [{ type: "venue", value: paper.venue }] : [])
      ];
      for (const entity of entities) {
        const id = entityId(entity.type, entity.value);
        if (!entityNodes.has(id)) {
          entityNodes.set(id, {
            id,
            type: entity.type,
            label: entity.value,
            title: entity.value,
            relevance: directEntityIds.has(id) ? "direct" : "secondary"
          });
        }
        edges.push({
          source: `paper:${paper.id}`,
          target: id,
          relevance: paper.id === focus.id ? "focus" : directEntityIds.has(id) ? "shared" : "secondary"
        });
      }
      const note = this.notes.find(item =>
        (item.parentPaperId && paper.paperlyId && item.parentPaperId === paper.paperlyId)
        || (item.parentPaperName && searchText(item.parentPaperName) === searchText(paper.shortTitle))
        || item.file.path.startsWith(`${paper.file.parent?.path || ""}/笔记/`)
      );
      if (note) {
        nodes.push({
          id: `note:${note.id}`,
          type: "note",
          label: note.label,
          title: note.title,
          note,
          relevance: paper.id === focus.id ? "direct" : "secondary"
        });
        edges.push({
          source: `paper:${paper.id}`,
          target: `note:${note.id}`,
          relevance: paper.id === focus.id ? "focus" : "secondary"
        });
      }
    }
    nodes.push(...entityNodes.values());
    return { nodes, edges, focus };
  }

  layoutGraph(graph) {
    const positions = new Map();
    const focusNode = graph.nodes.find(node => node.relevance === "focus");
    if (!focusNode) return positions;
    positions.set(focusNode.id, { x: 0, y: 0 });
    const direct = graph.nodes.filter(node => node.relevance === "direct");
    const matched = graph.nodes.filter(node => node.type === "paper" && node.relevance === "match");
    const related = graph.nodes.filter(node => node.type === "paper" && node.relevance === "related");
    const secondary = graph.nodes.filter(node => node.relevance === "secondary");
    this.placeRing(direct, 245, 0.18, positions, 14, 95);
    this.placeRing(matched, 455, -0.12, positions, 18, 115);
    this.placeRing(related, 570, 0.08, positions, 22, 120);
    this.placeRing(secondary, 730, -0.05, positions, 28, 110);
    return positions;
  }

  placeRing(nodes, baseRadius, phase, positions, capacity, ringGap) {
    nodes.forEach((node, index) => {
      const ring = Math.floor(index / capacity);
      const ringNodes = nodes.slice(ring * capacity, (ring + 1) * capacity);
      const localIndex = index - ring * capacity;
      const angle = phase + (Math.PI * 2 * localIndex) / Math.max(1, ringNodes.length)
        + ((hashText(node.id) % 31) - 15) / 220;
      const radius = baseRadius + ring * ringGap + (hashText(node.id) % 23);
      positions.set(node.id, {
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius * 0.72
      });
    });
  }

  renderGraph() {
    this.svg.replaceChildren();
    const graph = this.buildGraph();
    if (!graph.focus) {
      this.graphStatusEl.setText(this.papers.length ? "没有匹配节点，请调整查询条件" : "尚未发现 Paperly 文献节点");
      this.viewBox = null;
      return;
    }
    const positions = this.layoutGraph(graph);
    const visibleNodes = graph.nodes.filter(node => positions.has(node.id));
    const xValues = visibleNodes.map(node => positions.get(node.id).x);
    const yValues = visibleNodes.map(node => positions.get(node.id).y);
    const minX = Math.min(...xValues, -400) - 150;
    const maxX = Math.max(...xValues, 400) + 150;
    const minY = Math.min(...yValues, -260) - 130;
    const maxY = Math.max(...yValues, 260) + 130;
    this.fullBounds = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };

    const edgeLayer = svgElement("g", { class: "paperly-node-search-edges" });
    const nodeLayer = svgElement("g", { class: "paperly-node-search-nodes" });
    this.svg.append(edgeLayer, nodeLayer);
    for (const edge of graph.edges) {
      const source = positions.get(edge.source);
      const target = positions.get(edge.target);
      if (!source || !target) continue;
      const line = svgElement("line", {
        x1: source.x,
        y1: source.y,
        x2: target.x,
        y2: target.y,
        class: `paperly-node-search-edge is-${edge.relevance}`
      });
      edgeLayer.appendChild(line);
    }

    const crowded = visibleNodes.length > 46;
    for (const node of visibleNodes) {
      const position = positions.get(node.id);
      const group = svgElement("g", {
        class: `paperly-node-search-node is-${node.type} is-${node.relevance}`,
        transform: `translate(${position.x} ${position.y})`,
        tabindex: node.type === "paper" ? "0" : "-1"
      });
      const radius = node.relevance === "focus" ? (crowded ? 31 : 27)
        : node.type === "paper" ? 14
          : node.relevance === "direct" ? 11 : 8;
      const circle = svgElement("circle", {
        r: radius,
        fill: NODE_TYPES[node.type].color
      });
      const label = svgElement("text", {
        x: 0,
        y: radius + (node.relevance === "focus" ? 25 : 20),
        "text-anchor": "middle",
        class: "paperly-node-search-node-label"
      });
      label.textContent = truncate(node.label, node.relevance === "focus" ? 34 : 24);
      const title = svgElement("title");
      title.textContent = node.title;
      group.append(circle, label, title);
      if (node.type === "paper") {
        group.addEventListener("click", event => {
          event.stopPropagation();
          if (node.paper.id === this.focusPaper?.id) return;
          this.focusPaper = node.paper;
          this.renderResults();
          this.renderGraph();
        });
        group.addEventListener("dblclick", event => {
          event.stopPropagation();
          this.app.workspace.getLeaf(false).openFile(node.paper.file);
        });
        group.addEventListener("keydown", event => {
          if (event.key === "Enter") this.app.workspace.getLeaf(false).openFile(node.paper.file);
        });
      } else if (node.type === "note") {
        group.setAttribute("tabindex", "0");
        group.classList.add("is-openable");
        group.addEventListener("dblclick", event => {
          event.stopPropagation();
          this.app.workspace.getLeaf(false).openFile(node.note.file);
        });
        group.addEventListener("keydown", event => {
          if (event.key === "Enter") this.app.workspace.getLeaf(false).openFile(node.note.file);
        });
      }
      nodeLayer.appendChild(group);
    }

    this.graphStatusEl.setText(
      `聚焦：${graph.focus.shortTitle} · 显示 ${visibleNodes.length} 个节点 · 双击文献或笔记节点打开`
    );
    this.graphCrowded = crowded;
    this.focusCurrentNode(crowded);
  }

  setViewBox(viewBox) {
    this.viewBox = viewBox;
    this.svg.setAttribute("viewBox", `${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`);
  }

  focusCurrentNode(crowded = this.graphCrowded || false) {
    if (!this.focusPaper) return;
    const width = crowded ? 700 : 900;
    const height = crowded ? 470 : 610;
    this.setViewBox({ x: -width / 2, y: -height / 2, width, height });
  }

  fitGraph() {
    if (this.fullBounds) this.setViewBox({ ...this.fullBounds });
  }
}

module.exports = class PaperlyLiteratureSearchPlugin extends Plugin {
  async onload() {
    this.registerView(VIEW_TYPE, leaf => new PaperlyLiteratureSearchView(leaf, this));
    this.addRibbonIcon("network", "Paperly 文献节点查询", () => this.activateView());
    this.addCommand({
      id: "open-paperly-literature-search",
      name: "打开文献节点查询",
      callback: () => this.activateView()
    });
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, params => {
      this.activateView({
        keyword: params.keyword,
        year: params.year,
        title: params.title,
        affiliation: params.affiliation,
        venue: params.venue
      });
    });
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
  }

  async activateView(filters = {}) {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    this.app.workspace.revealLeaf(leaf);
    if (leaf.view instanceof PaperlyLiteratureSearchView) {
      await leaf.view.setFilters(filters);
    }
    if (!this.app.vault.getMarkdownFiles().some(file => file.path.startsWith(PAPER_FOLDER))) {
      new Notice("尚未发现 Paperly 文献节点，请先从 Paperly 同步文献库。");
    }
  }
};
