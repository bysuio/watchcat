import type Docker from 'dockerode';
import { detect, type ContainerFactsForDetection, type Detection } from './detect.js';

export interface SetupContextDeps {
  docker: Docker | null;
  exists: (hostPath: string) => boolean;
}

export interface SetupContext {
  detections: Detection[];
  /** Why the container list is missing, when it is. Host probing still ran. */
  dockerError: string | null;
}

/**
 * Gathers what detection needs: the container list, and whether the usual host config
 * directories exist.
 *
 * A Docker failure is not fatal — a web server installed on the host is still findable, and
 * saying "checked the filesystem only" beats refusing to help.
 */
export async function loadSetupContext(deps: SetupContextDeps): Promise<SetupContext> {
  let containers: ContainerFactsForDetection[] = [];
  let dockerError: string | null = null;

  if (deps.docker !== null) {
    try {
      const list = await deps.docker.listContainers({ all: false });
      containers = list.map((info) => ({
        name: (info.Names?.[0] ?? '').replace(/^\//, ''),
        image: info.Image,
        mounts: (info.Mounts ?? []).map((mount) => ({
          source: mount.Source ?? '',
          destination: mount.Destination ?? '',
        })),
      }));
    } catch (error) {
      dockerError = String(error);
    }
  }

  return { detections: detect(containers, deps.exists), dockerError };
}
