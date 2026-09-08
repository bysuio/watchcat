import Docker from 'dockerode';

/**
 * One container as the agent sees it — facts only.
 *
 * No `ok`, no `reason`, no include/exclude filtering: which containers matter and what counts
 * as healthy are policy, and policy lives in `watchcat.yml` on the watchcat server. Keeping it
 * out of here means changing a threshold never requires redeploying an agent.
 */
export interface ContainerFacts {
  name: string;
  containerId: string;
  image: string;
  /** running | exited | restarting | paused | created | dead */
  state: string;
  /** healthy | unhealthy | starting | none */
  health: string;
  startedAt: string | null;
  restartCount: number;
}

export async function collectContainers(docker: Docker): Promise<ContainerFacts[]> {
  const list = await docker.listContainers({ all: true });
  const facts: ContainerFacts[] = [];

  for (const info of list) {
    // A container can be removed between the list and the inspect — a deploy running right now
    // is the common case. Skip it rather than failing the whole snapshot; the next poll sees
    // the settled state.
    let details: Docker.ContainerInspectInfo;
    try {
      details = await docker.getContainer(info.Id).inspect();
    } catch {
      continue;
    }

    const startedAt = details.State.StartedAt ? new Date(details.State.StartedAt) : null;
    facts.push({
      name: details.Name.replace(/^\//, ''),
      containerId: details.Id,
      image: details.Config.Image,
      state: details.State.Status,
      health: details.State.Health?.Status ?? 'none',
      startedAt: startedAt && !Number.isNaN(startedAt.getTime()) ? startedAt.toISOString() : null,
      restartCount: details.RestartCount ?? 0,
    });
  }

  return facts;
}
