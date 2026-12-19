import { BeaconMessage, Storage, StorageKey, PermissionInfo } from '@ecadlabs/beacon-types'
import { StorageManager } from './StorageManager'
import { PermissionValidator } from './PermissionValidator'

/**
 * @internalapi
 *
 * The PermissionManager provides CRUD functionality for permission entities and persists them to the provided storage.
 */
export class PermissionManager {
  private readonly storageManager: StorageManager<StorageKey.PERMISSION_LIST>

  constructor(storage: Storage) {
    this.storageManager = new StorageManager(storage, StorageKey.PERMISSION_LIST)
  }

  public async getPermissions(): Promise<PermissionInfo[]> {
    return (await this.storageManager.getAll()) ?? []
  }

  public async getPermission(accountIdentifier: string): Promise<PermissionInfo | undefined> {
    return this.storageManager.getOne(
      (permission: PermissionInfo) => permission.accountIdentifier === accountIdentifier
    )
  }

  public async addPermission(permissionInfo: PermissionInfo): Promise<void> {
    return this.storageManager.addOne(
      permissionInfo,
      (permission: PermissionInfo) =>
        permission.accountIdentifier === permissionInfo.accountIdentifier &&
        permission.senderId === permissionInfo.senderId
    )
  }

  public async removePermission(accountIdentifier: string, senderId: string): Promise<void> {
    return this.storageManager.remove(
      (permission: PermissionInfo) =>
        permission.accountIdentifier === accountIdentifier && permission.senderId === senderId
    )
  }

  /**
   * Removes every permission for these account identifiers, for all dApps. Use
   * {@link removePermissionsWhere} to remove only one dApp's permissions.
   */
  public async removePermissions(accountIdentifiers: string[]): Promise<void> {
    return this.storageManager.remove((permission: PermissionInfo) =>
      accountIdentifiers.includes(permission.accountIdentifier)
    )
  }

  /** Removes the permissions the predicate selects, in one storage write. */
  public async removePermissionsWhere(
    predicate: (permission: PermissionInfo) => boolean
  ): Promise<void> {
    return this.storageManager.remove(predicate)
  }

  public async removeAllPermissions(): Promise<void> {
    return this.storageManager.removeAll()
  }

  public async hasPermission(message: BeaconMessage): Promise<boolean> {
    return PermissionValidator.hasPermission(
      message,
      this.getPermission.bind(this),
      this.getPermissions.bind(this)
    )
  }
}
