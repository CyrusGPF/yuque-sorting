# yuque-sorting

yuque-sorting 是配合 [chrome-extension-yuque（YuqueOut 修改版）](https://github.com/CyrusGPF/chrome-extension-yuque) 使用的 Obsidian 插件。两个插件共同用于将语雀文档迁移到 Obsidian，并在 Obsidian 中提供类似语雀目录的使用体验。

配套的浏览器扩展复刻自 [Navyum/chrome-extension-yuque](https://github.com/Navyum/chrome-extension-yuque)，并根据个人使用需求修改了源码，增加了与本插件配合所需的导出身份和顺序清单。

| 项目 | 负责的工作 |
|------|------------|
| [chrome-extension-yuque（浏览器扩展）](https://github.com/CyrusGPF/chrome-extension-yuque) | 从语雀导出文档、附件、目录层级、稳定 GUID 和 `_yuque_order.json` 顺序清单 |
| [yuque-sorting（本插件）](https://github.com/CyrusGPF/yuque-sorting) | 在 Obsidian 中手动恢复语雀目录顺序，并提供拖拽排序和文件夹笔记显示 |

完整中文操作手册请参阅：[YuqueOut 与 Yuque Sorting 使用说明](./使用说明.md)。

## 0.4.1 排序归档修复

刷新目录时，重新出现的项目会记录恢复操作，避免有效项目仍保留删除标记。若旧数据提示“删除标记与有效项目冲突”，请先备份插件目录，将各设备更新到同一版本。等同步和索引完成后，在一台设备的命令面板执行「核验并修复有效项目的删除标记」，再到「多设备排序与历史」校验结果。若项目缺失、GUID 重复或位置不符，修复会暂停。请保留原有日志和删除标记。

## 0.4.0 多设备增量排序

启用 Fast Note Sync 配置同步后，同级调序、跨目录移动、新建、重命名、删除和恢复的排序变化会写入独立的 `yqs-move-*.json`。各设备按统一规则合并记录。请保留并同步插件目录中的 **data.json 和所有 yqs-*.json 文件**。在命令面板打开「多设备排序与历史」可检查设备确认、查看记录、恢复位置、归档和安全清理。

升级前先备份整个插件目录，并让每台设备使用同一版本。0.3.x 不读取操作文件。文件内容和实际路径由同步服务传输。排序插件单独合并目录关系和落点。详见[使用说明](使用说明.md)与[协议设计](多设备排序设计.md)。

## 手机端（Android / iOS）

0.3.14 起，每台电脑和手机都可通过文件或文件夹菜单的“上移一位”“下移一位”调整共享顺序。手机长按项目打开菜单。拖拽、拖拽撤销和跨库自动复制仍仅限支持的桌面端。

启用 Fast Note Sync 及配置同步时，请确保每台设备都加载同一新版插件，并同步本插件的 `data.json` 和全部 `yqs-*.json` 文件。启动及接收同步时读取已有顺序，避免用下载中的目录重建共享排序。详见使用说明。

## Workflow

1. In YuqueOut, choose 64-bit (default) or 72-bit GUIDs. Markdown identities and `_yuque_order.json` are generated automatically.
2. Copy the exported knowledge base into an Obsidian vault.
3. Install this folder as `.obsidian/plugins/yuque-sorting/` and enable it. If `data.json` is absent, sync that file first or explicitly run **初始化本地目录顺序** for a genuinely new vault.
4. Run **恢复原语雀目录顺序**. New export IDs adopt exported identities once; later explicit runs restore order only.

## Precise drag and drop (desktop)

- Drop on the upper 30% of a title row to insert before it.
- Drop on the lower 30% to insert after it.
- Drop in the highlighted center of a folder or folder-note to move the item inside it.
- Follow the insertion line, target highlight, and pointer label for the exact action that will happen when released.
- Bind a custom hotkey to **撤销上一次语雀拖拽** in Obsidian. The current session keeps up to 50 safe undo steps without a timeout or repeated completion notices.

New files use `f-` identities and folders use independent `d-` identities. The suffix is Base62: 64-bit uses 11 alphanumeric characters and 72-bit uses 13. Legacy `f:`/`d:` identities remain readable. The plugin also detects exact duplicate GUIDs, can replace every vault identity without changing order, and keeps up to three on-demand backup files outside the always-loaded `data.json`.

The manifest is never imported automatically. An `exportId` initializes once unless the user explicitly invokes manifest-based order restoration; the plugin never deletes or rewrites it.

## Synced order data

An absent `data.json` leaves the plugin waiting without creating a competing local file. The settings page offers **检查同步数据** and explicit local initialization. While running, the plugin checks for external `data.json` changes and reloads a valid stable version. Independent changes to different folders can merge; overlapping changes pause writes and offer a choice after backing up the discarded version as `data-recovery-*.json`. Invalid, missing, or partially written data pauses writes rather than replacing it. A sync service can still choose not to download a remote version; the plugin cannot inspect a version that never reaches this vault.

The settings page also provides a read-only unmanaged-item audit, searchable multi-selection for GUID generation/regeneration, historical-vault takeover, and strict paired folder-note display. Pairing requires a direct `folder/folder.md` relationship plus identical `d-token`/`f-token` suffixes; hiding is DOM-only and never removes the note from ordering or disk.

## Compatibility note

Desktop **跨Vault合并（自动复制）** copies the contents of a selected source directory into the current Vault. Both fields offer native directory selection and absolute-path entry; an empty target means the current Vault root. Missing target directories are created only after final confirmation. Same-level conflicts offer whole-item replacement (with backups), renaming, or source-order numbering. Source files/order and unaffected target sibling order are preserved. Manual transfer-package import/export has been removed. See the Chinese guide for restrictions, cancellation, and recovery. No additional runtime dependency is required.

The File Explorer sorting hook uses Obsidian's internal `Folder.sort` implementation. It is guarded and falls back to Obsidian's default order if a future Obsidian release changes that internal interface. Ordinary folders moved in Windows Explorer are inherently weaker because their identity is stored in `data.json`; moving them inside Obsidian is recommended. Note identities remain stable because the guid travels in frontmatter.

## Development

Builds always update `dist/`. To also deploy into a local test Vault, set `YUQUE_ORDER_TEST_PLUGIN_DIR`, or create the ignored `.yuque-sorting.local.json` with a `testPluginDir` property pointing to that Vault's plugin directory. Without either setting, no Vault is modified. Deployment replaces only the three plugin artifacts and verifies that `data.json` is unchanged.

```bash
npm install
npm test
```

构建插件产物到 `dist/`：

```bash
npm run build
```

打包插件：

```bash
npm run pack
```

The build emits `main.js` beside `manifest.json` and `styles.css`, copies all three plugin artifacts into `dist/`, and deploys only those files to the configured test vault. Set `YUQUE_ORDER_TEST_PLUGIN_DIR` to override the default test-vault plugin directory. `data.json` and `guid-backups` are never copied or removed.

To update a manually loaded plugin, take the whole `dist/` folder and copy its three files into `.obsidian/plugins/yuque-sorting/`. Back up the entire plugin directory first. Preserve the vault-specific `data.json`, all `yqs-*.json` files, and backup files. The latest order is projected from the configuration and journal records.
