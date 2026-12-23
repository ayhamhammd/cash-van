import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RepTasksService } from './rep-tasks.service';
import { CompleteRepTaskDto } from './dto/rep-task.dto';
import { ammanDay } from './task-schedule';

/** The signed-in salesman's own daily tasks. */
@ApiTags('my-tasks')
@ApiBearerAuth()
@Controller({ path: 'my-tasks', version: '1' })
export class MyTasksController {
  constructor(private readonly service: RepTasksService) {}

  @Get()
  @ApiOperation({ summary: "My tasks for a day", description: 'Default: today in Amman.' })
  @ApiQuery({ name: 'date', required: false, example: '2026-12-23' })
  @ApiOkResponse({ description: 'MyTaskView[]' })
  mine(@CurrentUser('repId') repId: string | null, @Query('date') date?: string) {
    return this.service.myTasks(self(repId), date || ammanDay());
  }

  @Post(':id/done')
  @ApiOperation({ summary: 'Mark a task done', description: 'Idempotent per task, salesman and day.' })
  done(
    @CurrentUser('repId') repId: string | null,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteRepTaskDto,
  ) {
    return this.service.complete(self(repId), id, dto);
  }

  @Delete(':id/done')
  @ApiOperation({ summary: 'Undo "done"' })
  @ApiQuery({ name: 'day', required: true, example: '2026-12-23' })
  undone(
    @CurrentUser('repId') repId: string | null,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('day') day: string,
  ) {
    return this.service.uncomplete(self(repId), id, day);
  }
}

function self(repId: string | null): string {
  if (!repId) throw new ForbiddenException('Only a salesman has daily tasks');
  return repId;
}
