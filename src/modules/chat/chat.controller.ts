import { BlockWhileViewingAsParent, withSentByStaff } from '../../common/auth/parent-impersonation';
import { Controller, Get, Post, Param, Query, Body, UseGuards, UseInterceptors, UploadedFile, ParseIntPipe, BadRequestException, ForbiddenException, Res } from '@nestjs/common';
import { ChatService } from './chat.service';
import { ChatGateway } from './chat.gateway';
import { ChatMessageType } from '@prisma/client';
import { JwtStaffGuard } from '../../common/guards/jwt-staff.guard';
import { JwtParentGuard } from '../../common/guards/jwt-parent.guard';
import { JwtStaffOrParentGuard } from '../../common/guards/jwt-staff-or-parent.guard';
import { PoliciesGuard } from '../../common/guards/policies.guard';
import { CheckPolicies } from '../../decorators/check-policies.decorator';
import { Action } from '../auth/casl/actions';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiConsumes } from '@nestjs/swagger';
import { CurrentUser } from '../../decorators/current-user.decorator';
import type { IJwtStaffPayload } from '../auth/interfaces/jwt-payload.interface';

@ApiTags('Chat')
@ApiBearerAuth()
@Controller('chat')
export class ChatController {
  constructor(
    private readonly chatService: ChatService,
    private readonly chatGateway: ChatGateway,
  ) {}

  @Get('inbox')
  @UseGuards(JwtStaffGuard, PoliciesGuard)
  @CheckPolicies((ability) =>
    ability.can(Action.Read, 'Chat') || ability.can(Action.Manage, 'all'),
  )
  @ApiOperation({ summary: 'Get all conversations for admin inbox' })
  getInbox(@CurrentUser() user: any) {
    return this.chatService.getAdminInbox(user);
  }

  @Get('family/:familyId/students')
  @UseGuards(JwtStaffGuard, PoliciesGuard)
  @CheckPolicies((ability) =>
    ability.can(Action.Read, 'Chat') || ability.can(Action.Manage, 'all'),
  )
  @ApiOperation({ summary: 'Get all students belonging to a family' })
  getFamilyStudents(@Param('familyId', ParseIntPipe) familyId: number, @CurrentUser() user: any) {
    return this.chatService.getFamilyStudents(familyId, user);
  }

  @Get('students')
  @UseGuards(JwtParentGuard)
  @ApiOperation({ summary: 'Get all students belonging to the current parent' })
  getParentStudents(@CurrentUser() user: any) {
    return this.chatService.getParentStudents(user.familyId);
  }

  @Get('history/admin/:familyId')
  @UseGuards(JwtStaffGuard, PoliciesGuard)
  @CheckPolicies((ability) =>
    ability.can(Action.Read, 'Chat') || ability.can(Action.Manage, 'all'),
  )
  @ApiOperation({ summary: 'Admin fetch chat history with a family' })
  async getAdminChatHistory(
    @CurrentUser() user: any,
    @Param('familyId', ParseIntPipe) familyId: number,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    if (familyId === 0 && !this.canAccessAnnouncements(user)) {
      throw new ForbiddenException('Announcements chat access required');
    }
    await this.chatService.assertFamilyVisible(user, familyId);
    return this.chatService.getChatHistory(familyId, take ? parseInt(take) : 50, skip ? parseInt(skip) : 0);
  }

  @Get('history/parent')
  @UseGuards(JwtParentGuard)
  @ApiOperation({ summary: 'Parent fetch their own chat history' })
  getParentChatHistory(
    @CurrentUser() user: any,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    const familyId = user.familyId; 
    return this.chatService.getChatHistory(familyId, take ? parseInt(take) : 50, skip ? parseInt(skip) : 0);
  }

  @Post('media')
  @UseGuards(JwtStaffOrParentGuard)
  @ApiOperation({ summary: 'Upload an image/voice note and get the CDN URL' })
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } })) // 10MB
  uploadMedia(@UploadedFile() file: Express.Multer.File) {
    if (!file) {
      console.error('[ChatController] Upload failed: No file provided');
      throw new BadRequestException('No file uploaded');
    }
    console.log(`[ChatController] Received file: ${file.originalname} (${file.mimetype}, ${file.size} bytes)`);
    return this.chatService.uploadMedia(file);
  }

  @Post('messages')
  @UseGuards(JwtParentGuard)
  @ApiOperation({ summary: 'Parent sends a chat message (REST fallback, idempotent via mediaMetadata.tempId)' })
  async sendParentMessage(
    @CurrentUser() user: any,
    @Body() body: { messageType: ChatMessageType; content: string; mediaMetadata?: Record<string, unknown> },
  ) {
    const { newMessage, updatedConv, isDuplicate } = await this.chatService.createMessage(user.familyId, {
      senderType: 'GUARDIAN',
      messageType: body.messageType,
      content: body.content,
      // TAFSD-732: shows staff in the webapp that an admin sent it as the parent.
      mediaMetadata: withSentByStaff(body.mediaMetadata, user) ?? undefined,
    });

    if (!isDuplicate) {
      await this.chatGateway.broadcastNewMessage(
        user.familyId,
        newMessage,
        updatedConv,
        'GUARDIAN',
        body.messageType,
        body.content,
      );
    }

    return newMessage;
  }

  @Post('messages/admin')
  @UseGuards(JwtStaffGuard, PoliciesGuard)
  @CheckPolicies((ability) =>
    ability.can(Action.Read, 'Chat') || ability.can(Action.Manage, 'all'),
  )
  @ApiOperation({ summary: 'Admin sends a chat message via REST (offline fallback when socket is down)' })
  async sendAdminMessage(
    @CurrentUser() user: any,
    @Body() body: { familyId: number; messageType: ChatMessageType; content: string; mediaMetadata?: Record<string, unknown> },
  ) {
    await this.chatService.assertFamilyVisible(user, body.familyId);
    const senderName = user?.name || user?.username || 'TAFS Admin';
    const { newMessage, updatedConv, isDuplicate } = await this.chatService.createMessage(body.familyId, {
      senderType: 'ADMIN',
      messageType: body.messageType,
      content: body.content,
      mediaMetadata: body.mediaMetadata,
      senderName,
    });

    if (!isDuplicate) {
      await this.chatGateway.broadcastNewMessage(
        body.familyId,
        newMessage,
        updatedConv,
        'ADMIN',
        body.messageType,
        body.content,
      );
    }

    return newMessage;
  }

  @Post('mark-read')
  @BlockWhileViewingAsParent()
  @UseGuards(JwtParentGuard)
  @ApiOperation({ summary: 'Parent marks their messages as read' })
  async markParentRead(@CurrentUser() user: any) {
    await this.chatService.markAsRead(user.familyId, 'GUARDIAN');
    this.chatGateway.broadcastMessagesRead(user.familyId, 'GUARDIAN');
  }

  @Post('mark-read/admin/:familyId')
  @UseGuards(JwtStaffGuard, PoliciesGuard)
  @CheckPolicies((ability) =>
    ability.can(Action.Read, 'Chat') || ability.can(Action.Manage, 'all'),
  )
  @ApiOperation({ summary: 'Admin marks messages for a family as read' })
  async markAdminRead(@Param('familyId', ParseIntPipe) familyId: number, @CurrentUser() user: any) {
    await this.chatService.assertFamilyVisible(user, familyId);
    await this.chatService.markAsRead(familyId, 'ADMIN');
    this.chatGateway.broadcastMessagesRead(familyId, 'ADMIN');
  }

  @Post('messages/:messageId/acknowledge')
  @UseGuards(JwtParentGuard)
  @ApiOperation({ summary: 'Parent acknowledges a message that requires acknowledgment' })
  async acknowledgeMessage(
    @Param('messageId') messageId: string,
    @CurrentUser() user: any,
  ) {
    return this.chatService.acknowledgeMessage(messageId, user.familyId);
  }

  @Get('admin/messages/:messageId/acknowledgments')
  @UseGuards(JwtStaffGuard, PoliciesGuard)
  @CheckPolicies((ability) =>
    ability.can(Action.Read, 'Chat') || ability.can(Action.Manage, 'all'),
  )
  @ApiOperation({ summary: 'Admin: see which families have acknowledged a message' })
  getAcknowledgments(
    @Param('messageId') messageId: string,
    @CurrentUser() user: IJwtStaffPayload,
  ) {
    return this.chatService.getAcknowledgments(messageId, user);
  }

  @Get('media/proxy')
  @UseGuards(JwtStaffOrParentGuard)
  @ApiOperation({ summary: 'Proxy media to bypass CORS' })
  async proxyMedia(
    @CurrentUser() user: any,
    @Query('key') key: string,
    @Res() res: any,
  ) {
    let cleanKey = (key || '').trim().replace(/^\/+/, '');
    if (cleanKey.includes('digitaloceanspaces.com/')) {
      cleanKey = cleanKey.split('digitaloceanspaces.com/')[1];
    }
    await this.chatService.assertMediaAccess(user, cleanKey);
    const { buffer, mime } = await this.chatService.getMediaFile(cleanKey);
    res.set('Content-Type', mime);
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(buffer);
  }

  private canAccessAnnouncements(user: {
    role?: string;
    permissions?: string[];
  }): boolean {
    if (user?.role === 'SUPER_ADMIN') return true;
    const perms = user?.permissions ?? [];
    return (
      perms.includes('communication.view_chats') ||
      perms.includes('communication.send_announcements')
    );
  }
}
