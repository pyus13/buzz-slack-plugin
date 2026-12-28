// Clean inline SVG marks for Slack in Buzz (zero external asset requests).

export const SLACK_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none"><path d="M6.2 14.8a2 2 0 1 1-2-2h2v2zm1 0a2 2 0 0 1 4 0v5a2 2 0 0 1-4 0v-5z" fill="#E01E5A"/><path d="M9.2 6.2a2 2 0 1 1 2-2v2h-2zm0 1a2 2 0 0 1 0 4h-5a2 2 0 0 1 0-4h5z" fill="#36C5F0"/><path d="M17.8 9.2a2 2 0 1 1 2 2h-2v-2zm-1 0a2 2 0 0 1-4 0v-5a2 2 0 0 1 4 0v5z" fill="#2EB67D"/><path d="M14.8 17.8a2 2 0 1 1-2 2v-2h2zm0-1a2 2 0 0 1 0-4h5a2 2 0 0 1 0 4h-5z" fill="#ECB22E"/></svg>`;

export const SLACK_MARK_DATA_URI = `data:image/svg+xml;utf8,${encodeURIComponent(SLACK_MARK_SVG)}`;

export function makeIconHelpers(React) {
  const h = React.createElement;

  const Svg = ({ d, size = 16, strokeWidth = 1.8, fill = "none", className }) =>
    h(
      "svg",
      {
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill,
        stroke: "currentColor",
        strokeWidth,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": true,
        className,
        style: { flexShrink: 0, display: "block" },
      },
      Array.isArray(d) ? d.map((p, i) => h("path", { key: i, d: p })) : h("path", { d }),
    );

  const SlackMark = ({ size = 18 }) =>
    h("img", {
      src: SLACK_MARK_DATA_URI,
      width: size,
      height: size,
      alt: "",
      "aria-hidden": true,
      style: { display: "block", flexShrink: 0 },
    });

  return {
    SlackMark,
    InboxIcon: (p) => h(Svg, { ...p, d: ["M4 4h16v12l-3 4H7l-3-4V4z", "M4 13h5l2 3h2l2-3h5"] }),
    AtIcon: (p) => h(Svg, { ...p, d: ["M12 12m-4 0a4 4 0 1 0 8 0a4 4 0 1 0 -8 0", "M16 12v1.5a2.5 2.5 0 0 0 5 0v-1.5a9 9 0 1 0 -5.5 8.28"] }),
    BriefingIcon: (p) => h(Svg, { ...p, d: ["M5 5h14", "M5 10h14", "M5 15h9", "M5 20h6"] }),
    BackIcon: (p) => h(Svg, { ...p, d: ["M5 12h14", "M5 12l6-6", "M5 12l6 6"] }),
    ExpandIcon: (p) => h(Svg, { ...p, d: ["M15 4h5v5", "M14 10l6-6", "M9 20H4v-5", "M10 14l-6 6"] }),
    NextIcon: (p) => h(Svg, { ...p, d: "M9 6l6 6-6 6" }),
    CheckIcon: (p) => h(Svg, { ...p, d: "M5 12l5 5L20 7" }),
    ClockIcon: (p) => h(Svg, { ...p, d: ["M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0", "M12 7v5l3 3"] }),
    BookmarkIcon: ({ filled, ...p }) =>
      h(Svg, {
        ...p,
        fill: filled ? "currentColor" : "none",
        d: "M6 4h12a1 1 0 0 1 1 1v15l-7-4-7 4V5a1 1 0 0 1 1-1z",
      }),
    ExternalIcon: (p) => h(Svg, { ...p, d: ["M12 6H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6", "M11 13l9-9", "M15 4h5v5"] }),
    SparkleIcon: (p) => h(Svg, { ...p, d: ["M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z", "M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z"] }),
    SlidersIcon: (p) => h(Svg, { ...p, d: ["M4 6h16", "M4 12h16", "M4 18h16", "M8 4v4", "M16 10v4", "M10 16v4"] }),
    FilterIcon: (p) => h(Svg, { ...p, d: ["M4 6h16", "M7 12h10", "M10 18h4"] }),
    SendIcon: (p) => h(Svg, { ...p, d: ["M21 3L10 14", "M21 3l-7 18l-4-7l-7-4l18-7z"] }),
    EditIcon: (p) => h(Svg, { ...p, d: ["M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z", "M13.5 6.5l4 4"] }),
    LockIcon: (p) => h(Svg, { ...p, d: ["M5 11h14v9H5z", "M8 11V8a4 4 0 1 1 8 0v3"] }),
    ThreadIcon: (p) => h(Svg, { ...p, d: ["M4 6h16v9a2 2 0 0 1-2 2H9l-5 4V6z", "M8 10h8", "M8 13h5"] }),
    DmIcon: (p) => h(Svg, { ...p, d: "M21 11.5a8.38 8.38 0 0 1-.9 3.8a8.5 8.5 0 0 1-7.6 4.7a8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8a8.5 8.5 0 0 1 4.7-7.6a8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" }),
    BulbIcon: (p) => h(Svg, { ...p, d: ["M9 18h6", "M10 22h4", "M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"] }),
    UsersIcon: (p) => h(Svg, { ...p, d: ["M9 7m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0", "M3 20v-1a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v1", "M16 5.1a3 3 0 0 1 0 5.8", "M21 20v-1a4 4 0 0 0-3-3.85"] }),
    AlertIcon: (p) => h(Svg, { ...p, d: ["M12 9v4", "M12 17h.01", "M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18z"] }),
    RefreshIcon: (p) => h(Svg, { ...p, d: ["M20 11A8.1 8.1 0 0 0 4.5 9M4 5v4h4", "M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4"] }),
    CopyIcon: (p) => h(Svg, { ...p, d: ["M8 8m0 2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2z", "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"] }),
    HashIcon: (p) => h(Svg, { ...p, d: ["M5 9h14", "M5 15h14", "M11 4L7 20", "M17 4l-4 16"] }),
    SmilePlusIcon: (p) => h(Svg, { ...p, d: ["M12 21a9 9 0 1 0-9-9a9 9 0 0 0 9 9z", "M9 10h.01", "M15 10h.01", "M9 14.5c.8 1 1.8 1.5 3 1.5s2.2-.5 3-1.5"] }),
    PinIcon: ({ filled, ...p }) =>
      h(Svg, { ...p, fill: filled ? "currentColor" : "none", d: ["M15 4.5l-4 4l-4 1.5l-1.5 1.5l7 7l1.5-1.5l1.5-4l4-4z", "M9 15l-4.5 4.5", "M14.5 4l5.5 5.5"] }),
    TrashIcon: (p) => h(Svg, { ...p, d: ["M4 7h16", "M10 11v6", "M14 11v6", "M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12", "M9 7V4h6v3"] }),
    PaperclipIcon: (p) => h(Svg, { ...p, d: "M15 7l-6.5 6.5a1.5 1.5 0 0 0 3 3L18 10a3 3 0 0 0-6-6l-6.5 6.5a4.5 4.5 0 0 0 9 9L20 14" }),
    SearchIcon: (p) => h(Svg, { ...p, d: ["M10 10m-7 0a7 7 0 1 0 14 0a7 7 0 1 0 -14 0", "M21 21l-6-6"] }),
    PlusIcon: (p) => h(Svg, { ...p, d: ["M12 5v14", "M5 12h14"] }),
    CloseIcon: (p) => h(Svg, { ...p, d: ["M18 6L6 18", "M6 6l12 12"] }),
    MoreHorizontalIcon: (p) => h(Svg, { ...p, d: ["M5 12h.01", "M12 12h.01", "M19 12h.01"], strokeWidth: 2.6 }),
    ChevronDownIcon: (p) => h(Svg, { ...p, d: "M6 9l6 6l6-6" }),
    ChevronRightIcon: (p) => h(Svg, { ...p, d: "M9 6l6 6l-6 6" }),
    PanelIcon: (p) => h(Svg, { ...p, d: ["M6 5h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z", "M9.5 5v14"] }),
    ShieldCheckIcon: (p) => h(Svg, { ...p, d: ["M12 3l7 4v5c0 4.5-3 7.8-7 9c-4-1.2-7-4.5-7-9V7l7-4z", "M9 12l2 2l4-4"] }),
  };
}
