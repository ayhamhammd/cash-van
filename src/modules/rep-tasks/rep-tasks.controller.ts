import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import { CurrentUser, type AuthenticatedUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { RepScopeService } from '../users/rep-scope.service';
import { RepTasksService } from './rep-tasks.service';
import { SaveRepTaskDto } from './dto/rep-task.dto';

/**
 * Daily tasks set from the dashboard. A supervisor limited to some salesmen
 * gives tasks to his own salesmen only, and sees only theirs in the report.
 */
@ApiTags('rep-tasks')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller({ path: 'rep-tasks', version: '1' })
export class RepTasksController {
  constructor(
    private readonly service: RepTasksService,
    private readonly repScope: RepScopeService,
  ) {}

  @Get()
  @Roles('admin', 'manager', 'supervisor')
  @ApiOperation({ summary: 'List daily tasks', description: 'Optionally only those that can fall between from and to.' })
  @ApiOkResponse({ description: 'RepTaskView[]' })
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.service.list(await this.actor(user), { from, to });
  }

  @Get('report')
  @Roles('admin', 'manager', 'supervisor')
  @ApiOperation({
    summary: 'Daily tasks report',
    description: 'Per salesman and day: the tasks that fell due, which were done, when, where and his note.',
  })
  @ApiOkResponse({ description: '{ from, to, rows, total, done }' })
  async report(
    @CurrentUser() user: AuthenticatedUser,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('repId', new ParseUUIDPipe({ optional: true })) repId?: string,
  ) {
    return this.service.report(from, to, await this.repScope.visibleRepIds(user), repId);
  }

  @Post()
  @Roles('admin', 'manager', 'supervisor')
  @ApiOperation({ summary: 'Add a daily task', description: 'Notifies every salesman it is for.' })
  async create(@Body() dto: SaveRepTaskDto, @CurrentUser() user: AuthenticatedUser) {
    return this.service.create(dto, await this.actor(user));
  }

  @Patch(':id')
  @Roles('admin', 'manager', 'supervisor')
  @ApiOperation({ summary: 'Change a daily task', description: 'Notifies every salesman it is now for.' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveRepTaskDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.service.update(id, dto, await this.actor(user));
  }

  @Delete(':id')
  @Roles('admin', 'manager', 'supervisor')
  @ApiOperation({ summary: 'Delete a daily task', description: 'Its completions stay in the report history.' })
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.service.remove(id, await this.actor(user));
  }

  private async actor(user: AuthenticatedUser) {
    return { sub: user.sub, visibleRepIds: await this.repScope.visibleRepIds(user) };
  }
}
