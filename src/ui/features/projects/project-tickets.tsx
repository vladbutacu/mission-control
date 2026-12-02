import { useState } from "preact/hooks";

import { relativeTime } from "@ui/app/state.js";
import { navigate } from "@ui/app/router.js";
import { uiLegacyStatus } from "@ui/app/task-status.js";
import { icon } from "@ui/shell/icons.js";
import { confirmDeleteTickets } from "@ui/features/tasks/delete-tickets.js";
import type { HarnessTask } from "@ui/app/types.js";
import { DEFAULT_TICKET_FILTER, filterProjectTickets, projectTicketStatuses, type TicketTableFilter } from "./ticket-table.js";

export function ProjectTickets({ tasks }: { tasks: HarnessTask[] }) {
  const [filter, setFilter] = useState<TicketTableFilter>(DEFAULT_TICKET_FILTER);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState(false);
  const statuses = projectTicketStatuses(tasks);
  const rows = filterProjectTickets(tasks, filter);

  const selected = rows.filter(({ id }) => selectedIds.has(id));
  const allSelected = rows.length > 0 && selected.length === rows.length;

  function select(ids: string[], checked: boolean): void {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function deleteSelected(): Promise<void> {
    setDeleting(true);
    try {
      select(await confirmDeleteTickets(selected), false);
    } finally {
      setDeleting(false);
    }
  }

  return (
  <section class="project-tickets">
    <div class="project-section-head">
      <h2>Tickets</h2>
      <span class="muted">{tasks.length ? `${tasks.length} scoped` : "No tickets"}</span>
    </div>
    {tasks.length ? (
      <>
        <div class="ticket-table-filters">
          <input
            class="input ticket-filter-name"
            type="search"
            placeholder="Filter by name"
            aria-label="Filter tickets by name"
            value={filter.name}
            onInput={(event) =>
              setFilter({ ...filter, name: (event.currentTarget as HTMLInputElement).value })
            }
          />
          <select
            class="select ticket-filter-status"
            aria-label="Filter tickets by status"
            value={filter.status}
            onChange={(event) =>
              setFilter({ ...filter, status: (event.currentTarget as HTMLSelectElement).value })
            }
          >
            <option value="all">All statuses</option>
            {statuses.map((status) => (
              <option value={status} key={status}>
                {status}
              </option>
            ))}
          </select>
          {rows.length ? (
            <label class="ticket-select">
              <input
                type="checkbox"
                checked={allSelected}
                ref={(input) => { if (input) input.indeterminate = selected.length > 0 && !allSelected; }}
                disabled={deleting}
                onChange={(event) => select(rows.map(({ id }) => id), event.currentTarget.checked)}
              />
              Select visible
            </label>
          ) : null}
          {selected.length ? (
            <button type="button" class="btn btn-danger" disabled={deleting} onClick={() => void deleteSelected()}>
              Delete selected ({selected.length})
            </button>
          ) : null}
        </div>
        {rows.length ? (
          <div class="project-ticket-table-scroll">
            <table class="project-ticket-table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <button
                      class="ticket-sort-toggle"
                      type="button"
                      onClick={() =>
                        setFilter({
                          ...filter,
                          sort: filter.sort === "updated-desc" ? "updated-asc" : "updated-desc"
                        })
                      }
                    >
                      <span>Updated</span>
                      <span
                        class={`ticket-sort-caret${filter.sort === "updated-asc" ? " is-asc" : ""}`}
                      >
                        <span dangerouslySetInnerHTML={{ __html: icon("chevron-down", 12) }} />
                      </span>
                    </button>
                  </th>
                  <th scope="col">Branch</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((task) => (
                  <tr class="project-ticket-row" key={task.id}>
                    <td>
                      <div class="ticket-select">
                        <input
                          type="checkbox"
                          aria-label={`Select ${task.title}`}
                          checked={selectedIds.has(task.id)}
                          disabled={deleting}
                          onChange={(event) => select([task.id], event.currentTarget.checked)}
                        />
                        <button
                          class="ticket-link"
                          type="button"
                          onClick={() => navigate("task", task.id)}
                        >
                          {task.title}
                        </button>
                      </div>
                    </td>
                    <td>
                      <span class="ticket-status-badge" data-status={uiLegacyStatus(task)}>
                        <span class="dot" />
                        {uiLegacyStatus(task)}
                      </span>
                    </td>
                    <td class="ticket-updated">{relativeTime(task.updatedAt)}</td>
                    <td class="ticket-branch">{task.branch ? task.branch : "-"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div class="empty-state">
            <h3>No matching tickets</h3>
            <p>Adjust the filters to see more tickets.</p>
          </div>
        )}
      </>
    ) : (
      <div class="empty-state">
        <h3>No tickets</h3>
        <p>Create a project conversation above to open the first scoped ticket.</p>
      </div>
    )}
  </section>
  );
}
