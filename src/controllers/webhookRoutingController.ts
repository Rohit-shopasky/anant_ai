import { JsonController, Post, Get, Put, Delete, Body, Param } from 'routing-controllers'
import { OpenAPI } from 'routing-controllers-openapi'
import { WebhookRoutingService } from '../service'
import { Authorize, CurrentUser } from '../decorators'
import {  Role, UserProfile } from '../typings'
import { CreateWebhookRoutingDto, UpdateWebhookRoutingDto } from '../dto'

@JsonController('/webhook-routing')
export class WebhookRoutingController {
  private webhookRoutingService = WebhookRoutingService.Instance

  @Post('/')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Create a webhook routing (superadmin only)',
    tags: ['Webhook Routing'],
    description: 'Maps a Meta phone_number_id (mobileNumber) to a tenant backend URL and its Meta app secret. Used by the inbound proxy service.',
  })
  async create(
    @Body() body: CreateWebhookRoutingDto,
    @CurrentUser() userProfile: UserProfile
  ) {
    return await this.webhookRoutingService.createWebhookRouting(body, userProfile)
  }

  @Get('/')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'List all webhook routings',
    tags: ['Webhook Routing'],
  })
  async list() {
    return await this.webhookRoutingService.getWebhookRoutings()
  }

  @Put('/:id')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Update a webhook routing',
    tags: ['Webhook Routing'],
  })
  async update(
    @Param('id') id: string,
    @Body() body: UpdateWebhookRoutingDto,
    @CurrentUser() userProfile: UserProfile
  ) {
    return await this.webhookRoutingService.updateWebhookRouting(id, body, userProfile)
  }

  @Delete('/:id')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Soft delete a webhook routing',
    tags: ['Webhook Routing'],
  })
  async delete(@Param('id') id: string, @CurrentUser() userProfile: UserProfile) {
    return this.webhookRoutingService.deleteWebhookRouting(id, userProfile)
  }
}
