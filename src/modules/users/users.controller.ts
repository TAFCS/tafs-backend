import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpStatus,
  HttpCode,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { PoliciesGuard } from '../../common/guards/policies.guard';
import { TileActionGuard } from '../../common/guards/tile-action.guard';
import { CheckPolicies } from '../../decorators/check-policies.decorator';
import { RequireAction, RequireAnyTile } from '../../decorators/require-action.decorator';
import { Action } from '../auth/casl/actions';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { SetPermissionDto } from './dto/set-permission.dto';
import { UpdateRolePermissionDto } from './dto/update-role-permission.dto';
import { SearchUsersQueryDto } from './dto/search-users-query.dto';
import { createApiResponse } from '../../utils/serializer.util';
import { CurrentUser } from '../../decorators/current-user.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';
import { StaffRole } from '@prisma/client';

@Controller('users')
@UseGuards(JwtStaffGuard, PoliciesGuard, TileActionGuard)
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Get()
  @CheckPolicies((ability) => ability.can(Action.Read, 'User'))
  @RequireAction('system.people_access#view')
  async listUsers(@CurrentUser() caller: IJwtStaffPayload) {
    const users = await this.usersService.listUsers(caller);
    return createApiResponse(users, HttpStatus.OK, 'Users retrieved successfully');
  }

  // TAFSD-793: the People & Access search box. Guarded and scoped exactly like
  // the list above, so it can never find someone the list would hide.
  @Get('search-simple')
  @CheckPolicies((ability) => ability.can(Action.Read, 'User'))
  @RequireAction('system.people_access#view')
  async searchSimple(@Query() query: SearchUsersQueryDto, @CurrentUser() caller: IJwtStaffPayload) {
    const users = await this.usersService.searchSimple(query, caller);
    return createApiResponse(users, HttpStatus.OK, 'Search results retrieved successfully');
  }

  // Shared with the Employee Directory's own Portal Account tab (already
  // rolled out, gated there by hr.employee_directory#portal.edit) — not
  // decorated here, same as any other route this tile shares with another.
  // See the scope/tile-permission handoff and the Vouchers rollout for why.
  @Get('check-username')
  @RequireAnyTile('hr.employee_directory', 'hr.register_employee')
  @CheckPolicies((ability) => ability.can(Action.Read, 'User'))
  async checkUsername(@Query('username') username: string) {
    const available = await this.usersService.isUsernameAvailable(username || '');
    return createApiResponse({ available }, HttpStatus.OK, 'Username availability checked');
  }

  @Get(':id/reveal-password')
  @CheckPolicies((ability) => ability.can(Action.Update, 'User'))
  @RequireAction('system.people_access#reveal_password')
  async revealPassword(@Param('id') id: string, @CurrentUser() caller: IJwtStaffPayload) {
    const data = await this.usersService.revealPassword(id, caller.username || caller.sub, caller);
    return createApiResponse(data, HttpStatus.OK, 'Password revealed successfully');
  }

  @Get(':id')
  @CheckPolicies((ability) => ability.can(Action.Read, 'User'))
  @RequireAction('system.people_access#view')
  async findUser(@Param('id') id: string, @CurrentUser() caller: IJwtStaffPayload) {
    const user = await this.usersService.getUserForViewer(id, caller);
    return createApiResponse(user, HttpStatus.OK, 'User details retrieved successfully');
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @CheckPolicies((ability) => ability.can(Action.Create, 'User'))
  @RequireAction('system.people_access#create')
  async createUser(@Body() dto: CreateUserDto, @CurrentUser() creator: IJwtStaffPayload) {
    const user = await this.usersService.createUser(dto, creator.sub, creator);
    return createApiResponse(user, HttpStatus.CREATED, 'User created successfully');
  }

  // Only `view` at the route: this PUT writes fields of both the Identity and
  // Job tabs, so UsersService authorises it per field (USER_FIELD_TAB_MAP) and,
  // for a non-super-admin, refuses their own account, a SUPER_ADMIN's, a role
  // above their own access and a password on an account above them.
  @Put(':id')
  @CheckPolicies((ability) => ability.can(Action.Update, 'User'))
  @RequireAction('system.people_access#view')
  async updateUser(@Param('id') id: string, @Body() dto: UpdateUserDto, @CurrentUser() editor: IJwtStaffPayload) {
    const user = await this.usersService.updateUser(id, dto, editor.username || editor.sub, editor);
    return createApiResponse(user, HttpStatus.OK, 'User updated successfully');
  }

  @Get(':id/permissions')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Permission'))
  @RequireAction('system.people_access#view')
  async getUserPermissions(@Param('id') id: string, @CurrentUser() caller: IJwtStaffPayload) {
    const user = await this.usersService.findUserById(id, caller);
    const permissions = await this.usersService.getUserPermissionState(id, user.role);
    return createApiResponse(permissions, HttpStatus.OK, 'User permissions retrieved successfully');
  }

  @Post(':id/permissions')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Permission'))
  @RequireAction('system.people_access#access.edit')
  async setPermission(
    @Param('id') id: string,
    @Body() dto: SetPermissionDto,
    @CurrentUser() grantor: IJwtStaffPayload,
  ) {
    const result = await this.usersService.setPermission(
      id,
      dto,
      grantor.sub,
      grantor.username || grantor.sub,
      grantor,
    );
    return createApiResponse(result, HttpStatus.OK, 'Permission override set successfully');
  }

  @Delete(':id/permissions/:key')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Permission'))
  @RequireAction('system.people_access#access.edit')
  async removePermissionOverride(
    @Param('id') id: string,
    @Param('key') key: string,
    @CurrentUser() editor: IJwtStaffPayload,
  ) {
    const result = await this.usersService.removePermissionOverride(
      id,
      key,
      editor.username || editor.sub,
      editor,
    );
    return createApiResponse(result, HttpStatus.OK, 'Permission override removed successfully');
  }

  // permissions/all, roles/:role/permissions, and roles/permissions below
  // belong to the separate Access Packs tile (system.access_packs, the
  // /system/permissions page). The write needs that tile's `manage`; a
  // non-super-admin may not touch SUPER_ADMIN's or their own role, and may
  // only add capabilities they hold (UsersService).

  @Get('permissions/all')
  @RequireAnyTile('system.access_packs')
  @CheckPolicies((ability) => ability.can(Action.Read, 'Permission'))
  async listAllPermissions() {
    const permissions = await this.usersService.listAllPermissions();
    return createApiResponse(permissions, HttpStatus.OK, 'Permissions list retrieved successfully');
  }

  @Get('roles/:role/permissions')
  @RequireAnyTile('system.access_packs')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Permission'))
  async getRolePermissions(@Param('role') role: StaffRole) {
    const permissions = await this.usersService.listRolePermissions(role);
    return createApiResponse(permissions, HttpStatus.OK, `Permissions for ${role} retrieved successfully`);
  }

  @Post('roles/permissions')
  @RequireAction('system.access_packs#manage')
  @CheckPolicies((ability) => ability.can(Action.Manage, 'Permission'))
  async updateRolePermission(
    @Body() dto: UpdateRolePermissionDto,
    @CurrentUser() editor: IJwtStaffPayload,
  ) {
    const result = await this.usersService.updateRolePermission(
      dto,
      editor.username || editor.sub,
      editor,
    );
    return createApiResponse(result, HttpStatus.OK, 'Role permission updated successfully');
  }
}
