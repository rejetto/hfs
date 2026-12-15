# Directory cache

The directory cache keeps physical directory listings and basic file metadata in RAM to speed up browsing and search. It stores names, entry types, sizes, timestamps and hidden flags. It does not store file contents and is not saved across restarts.

In **Admin → Shared files**, select a folder and choose **Directory cache**. Use **Home folder** to set the default for the whole tree. A virtual folder can set the default for its children even if it has no disk source. Save the changes to apply them.

| Setting | `directory_cache` in YAML | Behavior |
| --- | --- | --- |
| Inherit | Omit the key | Use the parent setting, shown in parentheses. Available below Home folder. |
| Disabled | `false` | Disable caching for this subtree. This is the default on Home folder. |
| Enabled | `true` | Scan at startup and use notifications from existing watchers. No additional watchers or scheduled rescans. |
| Enabled and watching | `watch` | Scan at startup and watch for changes without scheduled rescans. |
| Watch + rescan every hour | `1` | Watch for changes and rescan every hour. |
| Watch + rescan every 4 hours | `4` | Watch for changes and rescan every 4 hours. |
| Watch + rescan every 24 hours | `24` | Watch for changes and rescan every 24 hours. |
| Watch + rescan every week | `168` | Watch for changes and rescan every 168 hours. |

All enabled modes scan at startup. Enabling the cache while HFS is running starts the initial scan immediately. **Refresh now** refreshes the cached sources under the selected folder without changing their schedule. On Home folder it refreshes the entire cache.

For most local folders, **Enabled and watching** is enough. On network shares, the watcher may miss changes if notifications fail to arrive. Periodic rescans pick up those changes. Each rescan reads the directory tree again.

This example watches the local disk, skips the contents of `temp` and rescans the network share every four hours.

```yaml
vfs:
  directory_cache: watch
  children:
    - source: /data
      children:
        - source: /data/temp
          directory_cache: false
    - source: /mnt/network
      directory_cache: 4
```

To override a subfolder discovered on disk, add it explicitly under its parent in **Shared files**. A deeper folder can enable caching again. Multiple shares of the same disk path share one snapshot. If any share requests watching, HFS watches the path. The shortest requested periodic interval applies.

Click **Updating** to see the number of pending paths. For long lists, HFS shows the first and last ten paths and refreshes them every second. **Show more** loads the full list.

**Ready** means the update queue is empty. If a warning triangle appears next to **Ready** or **Updating**, click the status to see warnings grouped by cause. Expand **Path not found** to check for missing files, folders or disconnected drives. The preview prioritizes other errors and shows up to 20 paths in total. **Show more** reveals the remaining paths. Once the problem is fixed, use **Refresh now** to retry. Warnings disappear automatically when the operation succeeds.

## Refresh and filesystem watchers

**Enabled** updates listings when you make changes through HFS. If a recursive watcher on a parent folder reports a change in this folder, HFS updates the listing too. The parent's scheduled rescans skip this folder. Use **Refresh now** to pick up any changes HFS missed.

**Enabled and watching** and the periodic modes request recursive watchers so HFS can detect external changes even when no parent folder is watched.

During a refresh, HFS continues using the previous listings and replaces each one when its new contents have been read completely. A failed read does not erase the previous snapshot. HFS uses direct filesystem access for that directory until a scan succeeds. Direct filesystem access is also used for directories that have not been cached yet.

Filesystem notifications can be incomplete, especially on network shares such as SMB and NFS. Changes made by another client may not reach the watcher. A periodic refresh reconciles the cache with the actual contents even when notifications are missed.

For **Enabled and watching**, Admin shows **Periodic rescans are recommended** when HFS recognizes a network filesystem. Detection uses local drive and mount information and does not probe the network share. It runs when you select this mode and when its configured source paths change.

Detection is best effort: no suggestion does not mean that notifications are reliable. Symlinks, unusual mounts, virtual filesystems and changes to mounts while HFS is running may escape detection. The administrator chooses the refresh interval; HFS does not enable one automatically.

## VFS and permissions

The cache follows physical directories, sharing their snapshots when multiple VFS entries point to the same location. VFS permissions, masks, virtual names and user-specific visibility are applied when each request is handled. They are not stored in the cache.

Downloads, ZIP creation and other file operations access the filesystem. The cache can briefly lag behind external changes, so an entry shown in a listing may have changed or disappeared before it is opened.

Large shared trees require memory for their entries and operating-system resources for recursive watching. Initial scans and scheduled refreshes read the shared directory trees. Choose a periodic interval appropriate to the size and speed of your storage.

## Memory and performance example

With **Enabled and watching** on a local SSD, caching one million files increased HFS's resident memory by **546 MiB**. A recursive filename search took **1.71 seconds** with the directory cache and **2.45 seconds** when bypassing it. The initial scan took **31 seconds**.

| Files | Extra resident memory | Extra JS heap | Initial scan | Search bypassing cache | Search using cache |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 | 134 MiB | 45 MiB | 10.0 s | 0.38 s | 0.24 s |
| 500,000 | 321 MiB | 217 MiB | 12.9 s | 1.07 s | 0.83 s |
| 1,000,000 | 546 MiB | 437 MiB | 31.0 s | 2.45 s | 1.71 s |

Use the resident memory column (RSS) for capacity planning. It includes the JavaScript heap, so don't add the two columns. The cache retained about 460 bytes of heap per entry in the larger tests. File sizes matter less than the number of entries, the length of their names and the directory structure.

<details>
<summary>How we measured</summary>

Each value is the median of three fresh HFS 3.5.0-beta3 processes on an Apple M1 Max with 32 GB of RAM, macOS 27.2.1 and Node.js 24.23.0. Each subfolder contained 1,000 empty files with 15-character names. We measured the increase from the same process with caching disabled, after garbage collection at both points. These are steady-state measurements. Peak usage during a scan can be higher.

After the scan, we searched for one filename present in every subfolder using `get_file_list`, once with `cache: "no"` and once with the default settings. We alternated which search ran first and checked that both returned identical paths. The OS filesystem cache was warm in both cases. Timings varied, and one of the nine searches was slower with the HFS cache. Network shares, other operating systems and other search patterns can give different results.

</details>
