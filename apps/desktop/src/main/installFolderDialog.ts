import { app, dialog, type BrowserWindow } from 'electron'
import { installFolder } from './installFolder'

// The running app's install folder and the box that refuses a pick inside it,
// shared by every picker in main (installFolder.ts holds the rule).

export const appInstallFolder = installFolder({ packaged: app.isPackaged, platform: process.platform, execPath: process.execPath })

/** Says why a path inside the install folder is refused; true when the user
 *  chooses another. */
export function refuseInstallFolder(window: BrowserWindow | null): boolean {
  const zh = app.getLocale().toLowerCase().startsWith('zh')
  const options: Electron.MessageBoxSyncOptions = {
    type: 'warning',
    noLink: true,
    buttons: zh ? ['重新选择', '取消'] : ['Choose another folder', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    message: zh ? '不能把文件放在 WeftCut 的安装目录里' : "WeftCut's install folder can't hold your files",
    detail: zh
      ? `每次更新和卸载都会删除其中的所有内容：\n${appInstallFolder}\n\n请选择安装目录以外的位置。`
      : `Every update and uninstall deletes everything in it:\n${appInstallFolder}\n\nChoose a folder outside it.`,
  }
  return (window ? dialog.showMessageBoxSync(window, options) : dialog.showMessageBoxSync(options)) === 0
}
