export type TicketPanes = { first: string; second: string | null; active: "first" | "second" };

export function initialPanes(first: string): TicketPanes {
  return { first, second: null, active: "first" };
}

export function selectPane(panes: TicketPanes, id: string): TicketPanes {
  if (id === panes.first) return { ...panes, active: "first" };
  return { ...panes, second: id, active: "second" };
}

export function swapPanes(panes: TicketPanes): TicketPanes {
  if (!panes.second) return panes;
  return { first: panes.second, second: panes.first, active: panes.active === "first" ? "second" : "first" };
}

export function closePane(panes: TicketPanes, side: "first" | "second"): TicketPanes {
  if (!panes.second) return panes;
  return initialPanes(side === "first" ? panes.second : panes.first);
}

export function ticketFrameUrl(id: string): string {
  return "/?ticketPane=1#/task/" + encodeURIComponent(id);
}
