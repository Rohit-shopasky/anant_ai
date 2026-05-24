#!/bin/bash
yum update -y

echo "=============================="
echo "Installing Git..."
echo "=============================="
yum install git -y

echo "=============================="
echo "Installing Docker..."
echo "=============================="
yum install docker -y

systemctl start docker
systemctl enable docker

# Add ec2-user to docker group
usermod -aG docker ec2-user

echo "=============================="
echo "Installing Docker Compose..."
echo "=============================="



# ------------------------------
# Install Docker Compose (safe)
# ------------------------------
if [ ! -f /usr/local/bin/docker-compose ]; then
  sudo curl -L \
    "https://github.com/docker/compose/releases/latest/download/docker-compose-$(uname -s)-$(uname -m)" \
    -o /usr/local/bin/docker-compose
  sudo chmod +x /usr/local/bin/docker-compose
fi
echo "Docker & Compose Installed Successfully!"

# Remove buildx plugin (if exists)
sudo rm -f /usr/libexec/docker/cli-plugins/docker-buildx


echo "=============================="
echo "Installing CloudWatch Logs Agent..."
echo "=============================="

yum install awslogs -y

systemctl start awslogsd
systemctl enable awslogsd

echo "=============================="
echo "Configuring CloudWatch Logs..."
echo "=============================="

# Update AWS Region (change if needed)
sed -i 's/region = .*/region = ap-south-1/' /etc/awslogs/awscli.conf

# Configure Logs Example
cat <<EOL > /etc/awslogs/awslogs.conf

[general]
state_file = /var/lib/awslogs/agent-state

[/var/log/messages]
file = /var/log/messages
log_group_name = EC2-System-Logs
log_stream_name = {instance_id}
datetime_format = %b %d %H:%M:%S

[/var/log/docker]
file = /var/log/docker
log_group_name = EC2-Docker-Logs
log_stream_name = {instance_id}

EOL

# Restart CloudWatch agent
systemctl restart awslogsd

echo "=============================="
echo "Setup Completed Successfully 🚀"
echo "=============================="
